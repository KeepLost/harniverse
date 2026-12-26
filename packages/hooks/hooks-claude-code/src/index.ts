/**
 * Bridge for unmodified Claude Code command hooks on harness interception
 * extension points. It supports SessionStart, prompt/tool pre/post, Stop, and subagent
 * start/stop. It owns Claude payloads, environment, substitution, and decision
 * mapping; shared execution and parsing live in `dsh-hook-protocol`. Hooks held
 * in the session log (`hook/config`) run ahead of every discovered file source
 * and are seeded into each subagent. A workspace hook file runs only while its
 * bytes match the user's approval (`/hooks approve`), and an unsupervised
 * session is blocked while its workspace hooks are not in that state or when a
 * hook could not finish. It publishes `ctx.hookExecutor`, which
 * `@deepseek-ai/dsh-tool-hooks` requires.
 * `updatedInput` is logged and warned but not honored. Bespoke behavior should
 * use typed native plugins on the same extension points; see the
 * [hook-bridges Agent Note](../../../../.agents/notes/implemented/feature/2026-06-30-hook-bridges.md).
 * @module @deepseek-ai/dsh-hooks-claude-code
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  appendHookInvoked,
  appendHookResult,
  approveHookFile,
  claudeCodeSessionGroups,
  createDetachedRuns,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_STDERR_SUMMARY_MAX_CHARS,
  discoverHookConfigSources,
  homeHookAdapterPath,
  HookExecutor,
  isHookFileApproved,
  matchesMatcher,
  mergeHookOutputs,
  projectHookDirs,
  readHookApprovals,
  readHookConfigSnapshot,
  runHook,
  sessionHooks,
  type HookConfigDiscovery,
  type HookOutput,
  type MatcherGroup,
  type MergedHookOutcome,
} from '@deepseek-ai/dsh-hook-protocol'
// Pulls in the declaration-merged subagent events and the identity pairing their
// start/end edges.
import type { SubagentRunId, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { parseClaudeCodeConfig, type ClaudeCodeHookConfig, type ParsedClaudeConfig } from './config.ts'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { effectiveSupervisionMode } from '@deepseek-ai/dsh-supervision'
import { carrierKeyOf } from '@deepseek-ai/dsh-scope'
// Declaration merge only: types the optional command and prompt-context services consumed when composed.
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-system-prompt'

export const name = 'hooks-claude-code'
// `bash` is required to run hooks; the rest are read opportunistically via
// ctx.get so a deployment can load this bridge without every extension point present.
export const inject = ['shell']

/** Plugin config: an explicit CC config or generic automatic discovery roots. */
export interface Config {
  /**
   * Path to a `hooks.json` or a settings file whose `hooks` key holds the config.
   * Process-level: read once at load, a relative path resolves against the process
   * launch cwd, and it is a complete override of automatic discovery.
   */
  configPath?: string
  /**
   * Optional generic source lists used when `configPath` is omitted. Relative
   * project paths resolve against the session directory and each of its
   * ancestors up to its repository root, and run only while approved by the
   * user; other relative paths resolve against `root`. With no options, the
   * bridge discovers its dialect-specific user file and
   * `.dsh/hooks/claude-code.json` along that chain.
   */
  discovery?: HookConfigDiscovery | undefined
  /**
   * Replaces `${CLAUDE_PLUGIN_ROOT}` in command strings (the plugin's root dir).
   */
  pluginRoot?: string
  /**
   * Replaces `${CLAUDE_PROJECT_DIR}` in command strings AND is exported as the
   * `CLAUDE_PROJECT_DIR` env var for hook processes. When omitted, the env var
   * defaults per-run to the agent's session workspace (`session.header.cwd`, the
   * same dir the hook runs in) — Claude Code always exports this var, and common
   * unmodified hooks reference `$CLAUDE_PROJECT_DIR` for project-relative paths.
   */
  projectDir?: string
  /** Default per-hook timeout in ms when a hook sets none (CC default: 600000). */
  defaultTimeoutMs?: number
  /** Character cap for the `hook/result` event's persisted stderr summary. */
  stderrSummaryMaxChars?: number
}

/* jscpd:ignore-start -- sibling bridges expose the same generic discovery schema. */
export const Config: z<Config> = z.object({
  configPath: z.string(),
  discovery: z.union([z.object({
    root: z.union([z.string(), z.const(undefined)]),
    user: z.union([z.array(z.string()), z.const(undefined)]),
    project: z.union([z.array(z.string()), z.const(undefined)]),
    plugin: z.union([z.array(z.string()), z.const(undefined)]),
    policy: z.union([z.array(z.string()), z.const(undefined)]),
  }), z.const(undefined)]),
  pluginRoot: z.string(),
  projectDir: z.string(),
  defaultTimeoutMs: z.number().default(DEFAULT_HOOK_TIMEOUT_MS),
  stderrSummaryMaxChars: z.number().default(DEFAULT_STDERR_SUMMARY_MAX_CHARS),
})
/* jscpd:ignore-end */

/** A stable per-handler id so an invoked/result pair correlates in the log. */
let handlerCounter = 0
function nextHandlerId(point: string): string {
  return `claude-code:${point}:${++handlerCounter}`
}

/** The `{kind:'plugin'}` source stamped on every context this bridge injects. */
const PLUGIN_SOURCE: MessageSource = { kind: 'plugin', plugin: 'hooks-claude-code' }

/** The summary cap bounds a persisted event field — a positive integer or the slice misbehaves silently. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`hooks-claude-code: ${name} must be a positive integer`)
  }
}

/** A discovery with every layer list filled in. */
interface ResolvedDiscovery {
  readonly root: string
  readonly user: string[]
  readonly project: string[]
  readonly plugin: string[]
  readonly policy: string[]
}

/** Default user/project files for the shipped Standard-family bridge. */
function defaultDiscovery(): ResolvedDiscovery {
  return {
    root: resolveDshHome(),
    user: ['hooks/claude-code.json'],
    project: ['.dsh/hooks/claude-code.json'],
    plugin: [],
    policy: [],
  }
}

function resolveDiscovery(discovery: HookConfigDiscovery | undefined): ResolvedDiscovery {
  const defaults = defaultDiscovery()
  return {
    root: discovery?.root ?? defaults.root,
    user: discovery?.user ?? defaults.user,
    project: discovery?.project ?? defaults.project,
    plugin: discovery?.plugin ?? [],
    policy: discovery?.policy ?? [],
  }
}

/** The outcome of one hook point: what the hooks said, and the system's own block when there is one. */
interface PointOutcome {
  readonly merged: MergedHookOutcome
  /** Why an unsupervised session is blocked; absent when the hooks alone decide. */
  readonly blocked: string | undefined
}

/** Why a session's workspace hooks cannot be trusted to constrain it. */
type HookFileFault = 'unapproved' | 'changed'

/** One hook file and the bytes it held when it was read. */
interface HookFile {
  readonly path: string
  readonly bytes: Buffer
}

/** The file sources of one session. */
interface FileSources {
  /** Matcher groups per point, from the sources allowed to run. */
  readonly groups: Readonly<Record<string, readonly MatcherGroup[]>>
  /** Workspace hook files present but not approved by the user, with their bytes. */
  readonly unapproved: readonly HookFile[]
  /** The first fault among the workspace files; an unsupervised session blocks on it. */
  readonly fault: HookFileFault | undefined
}

const UNAPPROVED_BLOCK = 'blocked by the system: this session is unsupervised and its workspace hooks are not approved by a user, so no hook can be trusted to constrain it. A user must review them with /hooks approve before tools run here again'
const CHANGED_BLOCK = 'blocked by the system: a workspace hook file changed or disappeared after the user approved it, and this session is unsupervised. A user must review the hooks with /hooks approve before tools run here again'

/**
 * The session's durable supervision mode when no supervision service is
 * composed: its newest `supervision/mode` event alone, because the owned fold
 * is last-event-wins and nothing older can change its answer.
 * @param session - the session whose pinned mode is read.
 * @returns the one-event log the fold needs; empty before any pin.
 */
function supervisionLog(session: Session): readonly SessionEvent[] {
  const latest = session.latestEvent(['supervision/mode'])
  return latest === undefined ? [] : [latest]
}

/**
 * Whether the session runs without a human, where hooks constrain the model instead of serving it.
 * @param ctx - context carrying the optional supervision service.
 * @param agent - the session's agent; undefined for an agent-less call, which is never unsupervised.
 * @returns whether the effective supervision mode is `unsupervised`.
 */
function unsupervised(ctx: Context, agent: Agent | undefined): boolean {
  if (agent === undefined) return false
  const service = ctx.get('supervision')
  const mode = service !== undefined
    ? service.modeOf(agent.session)
    : effectiveSupervisionMode(supervisionLog(agent.session)) ?? 'unsupervised'
  return mode === 'unsupervised'
}

/**
 * The system's own block for one hook point of an unsupervised session.
 * @param strict - whether the session runs without a human.
 * @param fault - the state of the session's workspace hook files.
 * @param unfinished - whether a hook produced no exit code.
 * @param point - the hook point, named when a hook could not finish.
 * @returns the reason the session is blocked, or undefined when it is not.
 */
function blockReason(strict: boolean, fault: HookFileFault | undefined, unfinished: boolean, point: string): string | undefined {
  if (!strict) return undefined
  if (fault === 'unapproved') return UNAPPROVED_BLOCK
  if (fault === 'changed') return CHANGED_BLOCK
  return unfinished
    ? `blocked by the system: a ${point} hook could not finish (it failed to start, timed out, or was killed), and this session is unsupervised, so the call stops here. A user must repair that hook`
    : undefined
}

/** The bytes of a hook file, or undefined when it is absent or unreadable. */
function readHookBytes(path: string): Buffer | undefined {
  try {
    return readFileSync(path)
  } catch {
    // Absent or unreadable: nothing to approve or run.
    return undefined
  }
}

/** The workspace-relative project entries of a discovery; each governs every directory of a session's repository chain. */
function workspaceEntries(discovery: ResolvedDiscovery): readonly string[] {
  return discovery.project.filter(entry => !isAbsolute(entry))
}

/** The hook files that exist in the session directory and its ancestors up to the repository root, nearest first. */
function workspaceFilesOf(cwd: string, discovery: ResolvedDiscovery): readonly HookFile[] {
  return projectHookDirs(cwd)
    .flatMap(dir => workspaceEntries(discovery).map(entry => resolve(dir, entry)))
    .flatMap((path) => {
      const bytes = readHookBytes(path)
      return bytes === undefined ? [] : [{ path, bytes }]
    })
}

/** Command hooks in the bytes of one Claude-Code-dialect file; an unparsable file holds none. */
function countHooks(bytes: Buffer): number {
  try {
    return Object.values(parseClaudeCodeConfig(JSON.parse(bytes.toString('utf8'))).config)
      .reduce((total, groups) => total + groups.reduce((count, group) => count + group.hooks.length, 0), 0)
  } catch {
    // Unparsable content holds no runnable hook.
    return 0
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.plugin(HookExecutor, 'claude-code')
  // Validate before config parsing so a bad value cannot be hidden by its early return.
  const stderrSummaryMaxChars = config.stderrSummaryMaxChars ?? DEFAULT_STDERR_SUMMARY_MAX_CHARS
  assertPositiveInteger('stderrSummaryMaxChars', stderrSummaryMaxChars)
  const defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS
  // An explicit path preserves the original process-level behavior and fully
  // overrides discovery, so a source cannot be executed twice.
  let parsed: ClaudeCodeHookConfig = {}
  if (config.configPath !== undefined) {
    try {
      const raw: unknown = JSON.parse(readFileSync(config.configPath, 'utf8'))
      const result = parseClaudeCodeConfig(raw, {
        ...config.pluginRoot !== undefined ? { pluginRoot: config.pluginRoot } : {},
        ...config.projectDir !== undefined ? { projectDir: config.projectDir } : {},
      })
      parsed = result.config
      for (const s of result.skipped) {
        ctx.logger.warn(`hooks-claude-code: skipping unsupported "${s.type}" hook on ${s.event} (only command hooks run)`)
      }
    } catch (error: unknown) {
      ctx.logger.warn(`hooks-claude-code: could not load hook config "${config.configPath}": ${String(error)} — no hooks registered`)
      return
    }
  }

  /* jscpd:ignore-start -- sibling bridges load the same source snapshot around dialect parsers. */
  /**
   * The file sources that govern a session opened in `sessionCwd`: the groups
   * of every source allowed to run, the workspace files the user has not
   * approved, and the state that blocks an unsupervised session. A workspace
   * file runs only while its bytes match the user's approval; every other
   * source is owned by the deployment or the user.
   */
  function fileSources(sessionCwd: string | undefined): FileSources {
    if (config.configPath !== undefined) return { groups: parsed, unapproved: Object.freeze([]), fault: undefined }
    const chain = sessionCwd === undefined ? [] : projectHookDirs(sessionCwd)
    const discovery = resolveDiscovery(config.discovery)
    const workspaceFiles = chain.flatMap(dir => workspaceEntries(discovery).map(entry => resolve(dir, entry)))
    const sources = discoverHookConfigSources(sessionCwd, {
      ...discovery,
      project: [...discovery.project.filter(entry => isAbsolute(entry)), ...workspaceFiles],
    })
    const approvals = readHookApprovals(discovery.root)
    const gated = new Set(workspaceFiles)
    const unapproved: HookFile[] = []
    let fault: HookFileFault | undefined
    const admitted = sources.filter((source) => {
      if (!gated.has(source.path)) return true
      const bytes = readHookBytes(source.path)
      if (bytes === undefined) {
        if (approvals.digests.has(source.path)) fault ??= 'changed'
        return true
      }
      const approved = approvals.digests.get(source.path)
      if (approved !== undefined && isHookFileApproved(approvals, source.path, bytes)) return true
      unapproved.push({ path: source.path, bytes })
      fault ??= approved === undefined ? 'unapproved' : 'changed'
      return false
    })
    const vars = {
      ...config.pluginRoot !== undefined ? { pluginRoot: config.pluginRoot } : {},
      ...config.projectDir !== undefined ? { projectDir: config.projectDir } : {},
      ...config.projectDir === undefined && sessionCwd !== undefined ? { projectDir: sessionCwd } : {},
    }
    const snapshot = readHookConfigSnapshot<ParsedClaudeConfig>(
      admitted,
      raw => parseClaudeCodeConfig(raw, vars),
    )
    const merged: Record<string, readonly MatcherGroup[]> = {}
    for (const entry of snapshot.loaded) {
      for (const skipped of entry.value.skipped) {
        ctx.logger.warn(`hooks-claude-code: skipping unsupported "${skipped.type}" hook on ${skipped.event} from "${entry.source.path}" (only command hooks run)`)
      }
      for (const [point, groups] of Object.entries(entry.value.config)) {
        merged[point] = Object.freeze([...(merged[point] ?? []), ...groups])
      }
    }
    for (const failure of snapshot.failures) {
      ctx.logger.warn(`hooks-claude-code: could not load discovered hook config "${failure.source.path}" (${failure.source.layer}): ${String(failure.error)} — source skipped`)
    }
    return { groups: Object.freeze(merged), unapproved: Object.freeze(unapproved), fault }
  }
  /* jscpd:ignore-end */

  // Emit-shaped points run detached, so track their chains; disposal aborts
  // active hooks and drains continuations before resolving.
  const detached = createDetachedRuns()
  // Only the start edge guarantees registry access. Retain each local child
  // through its paired end so stop hooks keep the session workspace after the
  // handle unregisters the agent. Every retained entry relies on that paired
  // end; a producer that can omit it must provide another release edge.
  const subagentChildren = new Map<SubagentRunId, Agent>()
  ctx.effect(() => () => detached.drain(), 'hooks-claude-code: drain detached hook runs')

  /**
   * Run every command hook configured for `point` whose matcher selects
   * `matchQuery`, with the per-event `payload` on stdin, and fold the results.
   * Writes a `hook/invoked`/`hook/result` pair per hook when `opts.turn` names
   * an open turn. Detached lifecycle points omit the pair. An unsupervised
   * session is additionally blocked while its workspace hooks are not in the
   * approved state or when a hook could not finish; `blocked` names that system
   * decision, which no hook expressed. `matchQuery` is the event's matcher
   * subject (tool name, session source, …); `''` for events that ignore matchers.
   */
  async function runPoint(
    point: string,
    matchQuery: string,
    payload: unknown,
    opts: { agent?: Agent; turn?: number; readonly signal: AbortSignal },
  ): Promise<PointOutcome> {
    const files = fileSources(opts.agent?.session.header.cwd)
    const session = opts.agent?.session
    // The session-held layer runs FIRST — the specificity order
    // session → user → project → plugin → policy — ahead of every file source.
    // An explicit configPath overrides file discovery only, never the session.
    const sessionGroups = claudeCodeSessionGroups(session === undefined ? [] : sessionHooks(session), homeHookAdapterPath())[point] ?? []
    const groups: readonly MatcherGroup[] = [...sessionGroups, ...files.groups[point] ?? []]
    const outputs: HookOutput[] = []
    // Run the hook in the agent's session workspace (the `session/new` cwd on the session
    // header), not the executor or entry-point process's launch dir.
    const workdir = session?.header.cwd
    // CLAUDE_PROJECT_DIR: an explicit config value wins; otherwise default it to the session
    // workspace (the same dir the hook runs in).
    const projectDir = config.projectDir ?? workdir
    const hookEnv = projectDir !== undefined ? { CLAUDE_PROJECT_DIR: projectDir } : undefined
    let unfinished = false
    for (const group of groups) {
      if (!matchesMatcher(group.matcher, matchQuery, 'claude-code')) continue
      for (const hook of group.hooks) {
        const handlerId = nextHandlerId(point)
        if (session && opts.turn !== undefined) {
          appendHookInvoked(session, {
            turn: opts.turn, point, dialect: 'claude-code', handlerId,
            ...group.matcher !== undefined ? { matcher: group.matcher } : {},
          })
        }
        const { output, durationMs } = await runHook(ctx.shell, hook, {
          payload,
          defaultTimeoutMs,
          ...hookEnv ? { env: hookEnv } : {},
          ...workdir !== undefined ? { cwd: workdir } : {},
          signal: opts.signal,
          trailingNewline: true,
          // Discard a `hookSpecificOutput` block whose `hookEventName` names a
          // different event than the one firing (the schemas key it by event).
          expectedEventName: point,
        }, () => performance.now())
        outputs.push(output)
        if (output.exitCode === undefined) unfinished = true
        if (output.updatedInput !== undefined) {
          ctx.logger.warn(`hooks-claude-code: ${point} hook requested updatedInput, which is not yet honored (ignored)`)
        }
        if (output.systemMessage !== undefined) {
          ctx.logger.warn(`hooks-claude-code: ${point} hook emitted a systemMessage, which is not yet surfaced (ignored)`)
        }
        if (session && opts.turn !== undefined) {
          appendHookResult(session, { turn: opts.turn, point, handlerId, output, stderrSummaryMaxChars, durationMs })
        }
      }
    }
    const strict = unsupervised(ctx, opts.agent)
    if (strict && files.fault !== undefined) {
      ctx.logger.warn(`hooks-claude-code: ${files.fault === 'unapproved' ? 'workspace hooks are not approved by a user' : 'an approved workspace hook file changed or disappeared'} while the session is unsupervised; blocking ${point}`)
    }
    return { merged: mergeHookOutputs(outputs), blocked: blockReason(strict, files.fault, unfinished, point) }
  }

  /** Prepend one context without flattening source fields or other downstream metadata. */
  function prependContext(ours: UserMessage, theirs: UserMessage[] | undefined): UserMessage[] {
    return [ours, ...theirs ?? []]
  }

  // TODO(hook-continue-false): `merged.stop` is logged but needs a run-level halt mechanism.

  /** Build additional model context from hook output, or return undefined when empty. */
  function contextFrom(merged: MergedHookOutcome): UserMessage | undefined {
    if (merged.additionalContext.length === 0) return undefined
    const content: ContentBlock[] = merged.additionalContext.map(text => ({ type: 'text', text }))
    return createUserMessage({ content, source: PLUGIN_SOURCE })
  }

  // SessionStart injects context when its detached hook resolves; a slow hook
  // may miss the first request.
  // TODO(session-start-gating): add a startup gate before promising first-turn delivery.
  ctx.on('agent/session-start', ({ agent, source }) => {
    detached.track(runPoint('SessionStart', source, sessionStartPayload(ctx, agent, source), { agent, signal: detached.signal })
      .then(({ merged, blocked }) => {
        if (blocked !== undefined) ctx.logger.warn(`hooks-claude-code: SessionStart context withheld — ${blocked}`)
        const context = blocked === undefined ? contextFrom(merged) : undefined
        if (context) agent.inject(context)
      })
      .catch((error: unknown) => {
        ctx.logger.warn(`hooks-claude-code: SessionStart hook failed: ${String(error)}`)
      }))
  })

  // --- UserPromptSubmit → PreStepDecision. The prompt text is the payload; no
  // matcher subject (CC ignores matchers for this event). ---
  ctx.on('agent/pre-step', async ({ agent, messages, turn, signal }, next): Promise<PreStepDecision> => {
    if (messages.length === 0) return next()
    const content = messages.flatMap(message => message.content)
    const { merged, blocked } = await runPoint('UserPromptSubmit', '', promptPayload(ctx, agent, content), { agent, turn, signal })
    if (blocked !== undefined || merged.decision === 'deny') {
      if (blocked !== undefined) ctx.logger.warn(`hooks-claude-code: prompt rejected — ${blocked}`)
      return { kind: 'reject' }
    }
    // Delegate so later listeners may still rewrite or reject, then prepend our
    // context only to a downstream enter decision.
    const downstream = await next()
    const ours = contextFrom(merged)
    if (!ours || downstream.kind !== 'enter') return downstream
    return {
      kind: 'enter',
      messages: [...downstream.messages, ours],
    }
  })

  // --- PreToolUse → PreToolDecision. Matcher subject is the tool name. ---
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const turn = lastTurn(exec.agent)
    const { merged, blocked } = await runPoint('PreToolUse', exec.name, preToolPayload(ctx, exec), { ...exec.agent ? { agent: exec.agent } : {}, turn, signal: exec.signal })
    if (blocked !== undefined) return { kind: 'deny', reason: blocked }
    if (merged.decision === 'deny') return { kind: 'deny', reason: merged.reason ?? 'blocked by PreToolUse hook' }
    if (merged.decision === 'ask') return { kind: 'ask', ...merged.reason !== undefined ? { reason: merged.reason } : {} }
    return next()
  })

  // --- PostToolUse → PostToolDecision. Matcher subject is the tool name. ---
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const turn = lastTurn(exec.agent)
    const { merged, blocked } = await runPoint('PostToolUse', exec.name, postToolPayload(ctx, exec, result), { ...exec.agent ? { agent: exec.agent } : {}, turn, signal: exec.signal })
    const context = contextFrom(merged)
    if (blocked !== undefined) {
      return { kind: 'block', feedback: [{ type: 'text', text: blocked }] }
    }
    if (merged.decision === 'deny') {
      return { kind: 'block', feedback: [{ type: 'text', text: merged.reason ?? 'blocked by PostToolUse hook' }], ...context ? { additionalContexts: [context] } : {} }
    }
    // Our hooks did not block. DELEGATE so a later listener can still block/replace,
    // then fold our context onto its decision (a downstream block carries it too).
    const downstream = await next()
    if (!context) return downstream
    if (downstream.kind === 'block') {
      return { ...downstream, additionalContexts: prependContext(context, downstream.additionalContexts) }
    }
    return {
      ...downstream,
      additionalContexts: prependContext(context, downstream.additionalContexts),
    }
  })

  // A blocking Stop hook steers at the stopping boundary, which makes the
  // machine observe pending input and run another step.
  // TODO(stop-loop-guard): cap consecutive forced continuations; hooks must self-limit meanwhile.
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }): Promise<void> => {
    const { merged, blocked } = await runPoint('Stop', '', stopPayload(ctx, agent), { agent, turn, signal })
    if (blocked === undefined && merged.decision === 'deny') {
      // A blocking Stop hook forces continuation.
      const text = merged.reason ?? 'continue: blocked by Stop hook'
      agent.steer(createUserMessage({ content: [{ type: 'text', text }], source: PLUGIN_SOURCE }))
    }
  })

  // SubagentStart may inject child context; SubagentStop only observes. Both
  // use the live child's workspace and the generic agent-type matcher subject.
  ctx.on('subagent/start', (info) => {
    const child = ctx.get('agents')?.get(info.id)
    if (child !== undefined) subagentChildren.set(info.runId, child)
    detached.track(runPoint('SubagentStart', SUBAGENT_TYPE, subagentPayload(ctx, 'SubagentStart', info, child), { ...child ? { agent: child } : {}, signal: detached.signal })
      .then(({ merged, blocked }) => {
        if (blocked !== undefined) ctx.logger.warn(`hooks-claude-code: SubagentStart context withheld — ${blocked}`)
        const context = blocked === undefined ? contextFrom(merged) : undefined
        if (context && child) child.inject(context)
      })
      .catch((error: unknown) => { ctx.logger.warn(`hooks-claude-code: SubagentStart hook failed: ${String(error)}`) }))
  })
  ctx.on('subagent/end', (info) => {
    const child = subagentChildren.get(info.runId) ?? ctx.get('agents')?.get(info.id)
    subagentChildren.delete(info.runId)
    detached.track(runPoint('SubagentStop', SUBAGENT_TYPE, subagentPayload(ctx, 'SubagentStop', info, child), { ...child ? { agent: child } : {}, signal: detached.signal }))
  })

  /** Seed a fresh child with the delegating parent's session hooks (once, at subagent start). */
  ctx.on('subagent/start', function (this: unknown, info: SubagentRunInfo) {
    const parent = carrierKeyOf(this) as Agent | undefined
    const child = ctx.get('agents')?.get(info.id)
    if (parent === undefined || child === undefined) return
    const inherited = sessionHooks(parent.session)
    if (inherited.length === 0 || child.session.hasEvent('hook/config')) return
    child.session.append('hook/config', { hooks: [...inherited], source: 'delegation' })
  }, { global: true })

  /** Tell a supervised session which of its workspace hooks wait for the user's approval. */
  ctx.inject(['systemPrompt'], (scope: Context) => {
    scope.systemPrompt.context({
      name: 'hooks:approval',
      order: 107,
      text: (assembly) => {
        const agent = assembly.agent
        if (agent === undefined || unsupervised(ctx, agent)) return ''
        const files = fileSources(agent.session.header.cwd)
        if (files.unapproved.length === 0) return ''
        const hooks = files.unapproved.reduce((total, file) => total + countHooks(file.bytes), 0)
        return `${files.unapproved.length} workspace hook file(s) with ${hooks} hook(s) are not approved by the user and do not run; the user can review and approve them with /hooks approve.`
      },
    })
  })

  /** `/hooks` reports the hook files of the session's workspace; `/hooks approve` approves their current content. */
  ctx.inject(['commands'], (scope: Context) => {
    scope.commands.register({
      name: 'hooks',
      description: 'List hook files, or approve the workspace hooks with "approve"',
      input: { hint: '[approve]' },
      handler: ({ agent, rawInput }) => {
        const cwd = agent.session.header.cwd
        if (cwd === undefined) return { kind: 'error', text: 'this session has no workspace, so it has no workspace hooks to list or approve' }
        const input = rawInput.trim()
        if (input !== '' && input !== 'approve') return { kind: 'error', text: 'usage: /hooks [approve]' }
        const discovery = resolveDiscovery(config.discovery)
        const files = workspaceFilesOf(cwd, discovery)
        const hooks = files.reduce((total, file) => total + countHooks(file.bytes), 0)
        if (input === 'approve') {
          if (files.length === 0) return { kind: 'error', text: 'no workspace hook file exists in this session\'s repository' }
          for (const file of files) approveHookFile(discovery.root, file.path, file.bytes)
          return { kind: 'success', text: `approved ${files.length} workspace hook file(s) holding ${hooks} hook(s); they run from the next matching event` }
        }
        const approvals = readHookApprovals(discovery.root)
        const approved = files.filter(file => isHookFileApproved(approvals, file.path, file.bytes)).length
        const workspace = files.length === 0
          ? 'workspace hooks: none'
          : `workspace hooks: ${hooks} in ${files.length} file(s), ${approved === files.length ? 'approved' : 'not approved (run /hooks approve)'}`
        const userFiles = discovery.user
          .map(entry => ({ path: resolve(discovery.root, entry), bytes: readHookBytes(resolve(discovery.root, entry)) }))
          .filter(file => file.bytes !== undefined)
        return { kind: 'success', text: `${workspace}; global hooks: ${userFiles.length === 0 ? 'none' : countHooks(userFiles[0]?.bytes as Buffer)}` }
      },
    })
  })
}

/**
 * The `agent_type` value the bridge reports for SubagentStart/Stop. The harness
 * subagent seam carries no per-kind label, so the bridge uses Claude Code's own
 * Task-tool default — a hooks.json with a default/`*`/empty `agent_type` matcher
 * fires; a config matching a specific kind (e.g. `code-reviewer`) does not.
 */
const SUBAGENT_TYPE = 'general-purpose'

// --- Per-event stdin payloads (the CC DIALECT shape). Field names match CC's
// hook input schema; this is the part a bridge owns. ---

/** The last open turn number in the agent's log, or 0 without an agent. */
function lastTurn(agent: Agent | undefined): number {
  if (!agent) return 0
  const last = agent.session.latestEvent(['turn/start'])
  /* v8 ignore next -- agent-present callers are tool/stop extension points inside an open turn. */
  return last?.type === 'turn/start' ? last.data.turn : 0
}

/** Flatten content blocks to the text a hook payload carries (the common case). */
function blocksToText(content: ContentBlock[]): string {
  return content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('')
}

function base(ctx: Context, agent: Agent | undefined, event: string): Record<string, unknown> {
  return {
    session_id: agent?.session.header.id ?? '',
    transcript_path: agent === undefined
      ? ''
      : ctx.get('sessionPersistence')?.locate(agent.session.header)?.path ?? '',
    cwd: agent?.session.header.cwd ?? process.cwd(),
    hook_event_name: event,
  }
}

function sessionStartPayload(ctx: Context, agent: Agent, source: string): Record<string, unknown> {
  return { ...base(ctx, agent, 'SessionStart'), source }
}
function promptPayload(ctx: Context, agent: Agent, content: ContentBlock[]): Record<string, unknown> {
  return { ...base(ctx, agent, 'UserPromptSubmit'), prompt: blocksToText(content) }
}
function preToolPayload(ctx: Context, exec: ToolExecution): Record<string, unknown> {
  return { ...base(ctx, exec.agent, 'PreToolUse'), tool_name: exec.name, tool_input: exec.arguments, tool_use_id: exec.callId }
}
function postToolPayload(ctx: Context, exec: ToolExecution, result: ToolExecutionResult): Record<string, unknown> {
  return { ...base(ctx, exec.agent, 'PostToolUse'), tool_name: exec.name, tool_input: exec.arguments, tool_use_id: exec.callId, tool_response: blocksToText(result.content) }
}
function stopPayload(ctx: Context, agent: Agent): Record<string, unknown> {
  return { ...base(ctx, agent, 'Stop'), stop_hook_active: false }
}
/**
 * Build a SubagentStart/SubagentStop payload from the CC base (the child's
 * `session_id`/`cwd` when the child agent is available) plus the subagent-hook
 * fields. `agent_type` is the CC-default {@link SUBAGENT_TYPE}; `stop_hook_active`
 * is present on SubagentStop only (the loop-guard flag, always false).
 */
function subagentPayload(ctx: Context, event: 'SubagentStart' | 'SubagentStop', info: { id: string }, child: Agent | undefined): Record<string, unknown> {
  return {
    ...base(ctx, child, event),
    agent_id: info.id,
    agent_type: SUBAGENT_TYPE,
    ...event === 'SubagentStop' ? { stop_hook_active: false } : {},
  }
}
