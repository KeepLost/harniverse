/**
 * @deepseek-ai/dsh-headless — one-shot direct Agent driver. The bundle patch
 * rides over dsh-base without Host, HTTP, or browser plugins; this runner
 * creates or resumes one Agent through the core registry, drives the task to
 * quiescence, flushes its Session, reports the result, and exits. The same
 * runner answers the `sessions` and `models` list operations.
 *
 * @module @deepseek-ai/dsh-headless
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { PLAN_TEMPLATES } from '@deepseek-ai/dsh-agent-tool-presentation/plans'
import type { Agent, ModelSelection, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
// Empty type imports carry the loader Context merge for the settlement await
// and the cmdline Context merge for the appExit host value.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-model-policy'
import { SANDBOX_MODES } from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionTitleObservationResult } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { MISSING_TASK, TaskError, readTask } from './input.ts'
import { answer, reportEvent, shellExitCode, type HeadlessIo } from './output.ts'
import type { HeadlessStartupValues } from './startup.ts'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolPlanMemberView } from '@deepseek-ai/dsh-tools'
import { effectiveCwd } from '@deepseek-ai/dsh-working-directory'

/** Stable Cordis plugin name. */
export const name = 'headless-runner'

/** Core services required before the one-shot turn can start. */
export const inject = ['agentDefaultModel', 'agents', 'sessions', 'sandboxPolicy', 'approval', 'modelPolicy', 'tools']

/** Plugin config: the invocation resolved from this app's injected provider service. */
export type Config = HeadlessStartupValues

export const Config: z<Config> = z.object({
  operation: z.union(['run', 'sessions', 'models'] as const).default('run'),
  task: z.string(),
  json: z.boolean(),
  progress: z.boolean(),
  sessionId: z.string(),
  model: z.string(),
  permission: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS),
  toolPlan: z.string(),
})

/** A refusal the runner reports verbatim under its own code, unlike arbitrary stream or provider errors. */
class UsageError extends TaskError {
  constructor(readonly code: 'INVALID_PERMISSION' | 'INVALID_TOOL_PLAN', message: string) {
    super(message)
  }
}

/** The plan a session runs on, as `--json` reports it after the session row. */
interface ToolPlanRow {
  type: 'toolPlan'
  sessionId: string
  template: string
  revision: number
  members: readonly ToolPlanMemberView[]
}

/** One top-level session of this home, as `sessions` prints it. */
interface SessionRow {
  id: string
  createdAt: number
  cwd: string | null
  title: string | null
}

/** One model a fresh session may select, as `models` prints it. */
interface ModelRow {
  provider: string
  id: string
  name: string
}

/** Outcome of one owned run interval. */
interface RunOutcome {
  text: string
  reason: SessionEvent<'turn/end'>['data']['reason'] | undefined
}

/** The process streams the runner writes to; tests substitute captures. */
export const internals: { stdout: HeadlessIo['stdout']; stderr: HeadlessIo['stderr'] } = {
  stdout: process.stdout,
  stderr: process.stderr,
}

/** Aggregate the last assistant text and turn outcome in one owned interval. */
function summarize(events: readonly SessionEvent[]): RunOutcome {
  let started = false
  let text = ''
  let reason: SessionEvent<'turn/end'>['data']['reason'] | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      started = true
      reason = undefined
      continue
    }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const joined = answer(event)
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  return { text, reason }
}

/** Write one public error row under `--json`; the diagnostic on stderr is the caller's. */
function errorRow(io: HeadlessIo, code: string, message: string, json: boolean): void {
  if (json) io.stdout.write(`${JSON.stringify({ type: 'error', code, message })}\n`)
}

/**
 * Report an unexpected direct-driver failure and request a failing exit.
 * Only usage failures are echoed into the JSON stream; other diagnostics stay on stderr.
 */
function fail(io: HeadlessIo, error: unknown, json: boolean): void {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof UsageError ? error.code : error instanceof TaskError ? 'INVALID_TASK' : 'RUN_FAILED'
  errorRow(io, code, code === 'RUN_FAILED' ? 'Headless run failed' : message, json)
  io.stderr.write(`dsh: ${message}\n`)
  io.exit(1)
}

/** Reject incompatible roots before publishing a restored Agent or waking its inbox. */
function checkResume(agent: Agent, cwd: string): void {
  const header = agent.session.header
  if (header.origin !== undefined || header.agentProfile !== undefined || header.cwd !== cwd
    || effectiveCwd(agent) !== cwd || agent.inbox.hasPending) {
    throw new TaskError('session requires a compatible ordinary agent, the original directory and an empty inbox')
  }
}

/** Wait only for running descendants of this root. Child settlement can wake the parent again. */
async function settle(ctx: Context, agent: Agent): Promise<void> {
  for (;;) {
    await agent.whenIdle()
    const tree = new Set([agent])
    for (const candidate of ctx.agents.list()) {
      if ([...tree].some(owner => ctx.agents.isOwnedBy(candidate.id, owner))) tree.add(candidate)
    }
    const active = [...tree].filter(child => child.status === 'running')
    if (active.length === 0) return
    await Promise.all(active.map(child => child.whenIdle()))
  }
}

/**
 * List the home's top-level sessions in the engine's newest-first order.
 * @param ctx - plugin context carrying the session query service.
 * @returns one row per session whose header has no parent session.
 */
async function listSessions(ctx: Context): Promise<SessionRow[]> {
  const query = ctx.get('sessionQuery')
  if (query === undefined) throw new Error('headless-runner: listing sessions requires the sessionQuery service')
  // Header listing never opens the derived search index; only titles fold the logs.
  const records = (await query.listSessions()).filter(record => record.header.parentSession === undefined)
  const titles = await query.readTitleSnapshots(records.map(record => record.header.id))
  return records.map((record, index) => {
    const observed = titles[index] as SessionTitleObservationResult
    return {
      id: record.header.id,
      createdAt: record.header.createdAt,
      cwd: record.header.cwd ?? null,
      title: observed.status === 'fulfilled' ? observed.value.title?.title ?? null : null,
    }
  })
}

/**
 * List the models the default Model Policy profile admits for a fresh session,
 * so every listed `provider/model` passes the `--model` gate.
 * @param ctx - plugin context carrying the LLM registry and the model policy.
 * @returns rows sorted by provider, then model id; a provider that fails to list is skipped.
 */
async function listModels(ctx: Context): Promise<ModelRow[]> {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('headless-runner: listing models requires the llm service')
  const profile = ctx.modelPolicy.snapshotFor(ctx.modelPolicy.defaultProfileId())
  const rows = (await Promise.all(llm.listProviders().map(async (provider) => {
    try {
      return (await llm.listModels(provider.id))
        .filter(model => ctx.modelPolicy.allowsConcrete(profile, { provider: model.provider, model: model.id }))
        .map(model => ({ provider: model.provider, id: model.id, name: model.name }))
    } catch {
      // Swallows the provider's listing failure only: the Web catalog skips such a provider too.
      return []
    }
  }))).flat()
  return rows.sort((left, right) => left.provider.localeCompare(right.provider) || left.id.localeCompare(right.id))
}

/**
 * Drive one exclusive local task and request process exit.
 * @param ctx - plugin context carrying the Agent, default model, Session, and launcher IO services.
 * @param config - one-shot input, per-run controls, and output options.
 * @param io - process-facing effects.
 */
async function run(ctx: Context, config: Config, io: HeadlessIo): Promise<void> {
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  // Early process shutdown can dispose the tree while settlement is pending.
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return
  if (config.task === undefined) throw new TaskError(MISSING_TASK)

  const task = await readTask(config.task, process.stdin, process.stdin.isTTY)
  ctx.sandboxPolicy.limitWrites()
  ctx.approval.suspendApprovals()
  const cwd = process.cwd()
  const resumed = config.sessionId !== undefined
  const id = SessionId(config.sessionId ?? `session-${randomUUID()}`)
  if (resumed && (agents.get(id) !== undefined || sessions.get(id) !== undefined)) throw new TaskError('session already active')
  const fallback = defaultModel.currentSelection()
  // A requested model carries no reasoning effort and outranks a resumed session's recorded model.
  let selection: ModelSelection = config.model === undefined ? fallback : requestedModel(config.model, fallback, ctx.get('llm'))
  const setup = (agentCtx: Context): void => {
    if (resumed) {
      const subject = agentCtx.agent
      if (subject === undefined) throw new Error('headless resume requires an agent scope')
      checkResume(subject, cwd)
      if (config.model === undefined) selection = subject.session.requestHeader()?.config ?? selection
    }
    const selected: ModelSelectionRef = { current: selection, assembled: undefined }
    installModelSelection(agentCtx, selected)
    // The headless composition is its own roster: the shipped plans are
    // declared for this agent's scope alone, so a session that records a plan
    // restores it and a fresh one copies the plan the flag named, while every
    // other headless session stays planless.
    const subject = agentCtx.agent
    const template = resumed ? undefined : config.toolPlan
    if (template === undefined && !(resumed && subject?.session.latestEvent(['tools/plan']) !== undefined)) return
    agentCtx.tools.presentPlans(PLAN_TEMPLATES)
    if (subject !== undefined && template !== undefined) agentCtx.tools.initializeToolPlan(subject, template)
  }
  const agentOptions = { provider: selection.provider, model: selection.model }
  if (config.toolPlan !== undefined && resumed) {
    throw new UsageError('INVALID_TOOL_PLAN', '--tool-plan starts a new session on a plan; a resumed session keeps the plan it records')
  }
  if (config.toolPlan !== undefined && ctx.get('tools') === undefined) {
    throw new UsageError('INVALID_TOOL_PLAN', '--tool-plan needs a composition that mounts the tool registry')
  }
  const { agent } = resumed ? await agents.resume({ resumeSessionId: id, agentOptions, setup })
    : await agents.create({ sessionId: id, meta: { cwd }, agentOptions, setup })
  await agent.whenIdle()
  if (resumed) checkResume(agent, cwd)
  const profile = ctx.modelPolicy.initialize(agent.session)
  if (!ctx.modelPolicy.allowsConcrete(profile, selection)) throw new TaskError('model is not permitted by the session profile')
  let mode = ctx.sandboxPolicy.resolve({ session: agent.session }).mode
  if (config.permission !== undefined) {
    if (SANDBOX_MODES.indexOf(config.permission) > SANDBOX_MODES.indexOf(mode)) {
      throw new UsageError('INVALID_PERMISSION', `--permission ${config.permission} is wider than the effective ${mode}`)
    }
    // The limit lasts for the process; no session log or setting records it, and children inherit it.
    if (config.permission !== mode) {
      ctx.sandboxPolicy.limitMode(config.permission)
      mode = ctx.sandboxPolicy.resolve({ session: agent.session }).mode
    }
  }
  const emit = (row: { type: string; [key: string]: unknown }, progress?: string): void => {
    if (config.json) io.stdout.write(`${JSON.stringify(row)}\n`)
    if (config.progress && progress !== undefined) io.stderr.write(`dsh: ${progress}\n`)
  }
  const plan = ctx.get('tools')?.toolPlan(agent)
  emit({ type: 'session', sessionId: id, resumed, provider: selection.provider, model: selection.model, mode },
    `session ${id} (${mode}${plan === undefined ? '' : `, plan ${plan.template}`})`)
  if (plan !== undefined) {
    emit({ type: 'toolPlan', sessionId: id, template: plan.template, revision: plan.revision, members: plan.members } satisfies ToolPlanRow,
      `tool plan ${plan.template} revision ${plan.revision}: ${plan.members.filter(member => member.mode !== 'disabled').length} of ${plan.members.length} tools enabled`)
  }
  const firstSeq = agent.session.seq
  let failedAt = -1
  // Shell values exist only at execution. Pair the scalar with the committed result;
  // nested code-mode dispatches have no standalone root tool/result to pair with.
  const exits = new Map<string, number | null>()
  const offTool = ctx.on('tools/result', (exec, result) => {
    if (exec.agent !== agent || exec.parent !== undefined) return
    const code = shellExitCode(exec.name, result.value)
    if (code !== undefined) exits.set(exec.callId, code)
  })
  const offError = ctx.on('agent/error', ({ agent: subject }) => {
    if (subject === agent) failedAt = agent.session.seq
  })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (session !== agent.session) return
    if (event.type === 'turn/end' && event.seq >= failedAt) failedAt = -1
    if (config.json || config.progress) reportEvent(event, emit, exits)
  })
  const expiry = { reached: false }
  const deadline = config.timeoutMs === undefined ? undefined : setTimeout(() => {
    expiry.reached = true
    agent.cancel({ kind: 'hook', reason: 'RUN_TIMEOUT' })
  }, config.timeoutMs)
  try {
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: task }],
      source: { kind: 'user', origin: { channel: 'cli' } },
    }))
    await settle(ctx, agent)
  } finally {
    // The deadline bounds the task interval; the flush below is bookkeeping.
    clearTimeout(deadline)
    offTool()
    offEvent()
    offError()
  }
  await sessions.flush(agent.session)
  if (failedAt >= 0) throw new Error('agent failed without a terminal event')
  const outcome = summarize(agent.session.eventsFrom(firstSeq))
  const reason = outcome.reason === undefined ? null : { kind: outcome.reason.kind,
    code: outcome.reason.kind === 'error' ? outcome.reason.error.code : undefined }
  if (expiry.reached) {
    const message = `the run exceeded --timeout (${config.timeoutMs} ms)`
    errorRow(io, 'RUN_TIMEOUT', message, config.json === true)
    io.stderr.write(`dsh: ${message}\n`)
  }
  emit({ type: 'final', sessionId: id, reason, text: outcome.text }, reason?.kind ?? 'incomplete')
  if (!config.json) io.stdout.write(outcome.text + '\n')
  if (outcome.reason?.kind === 'error') {
    io.stderr.write(`dsh: ${outcome.reason.error.code}: ${outcome.reason.error.message}\n`)
  }
  io.exit(outcome.reason?.kind === 'completed' && !expiry.reached ? 0 : 1)
}

/**
 * Resolve `--model`: `provider/model` when the text before the first slash is a registered
 * provider, otherwise a model id under the default selection's provider (ids may contain slashes).
 * @param value - the option text.
 * @param fallback - the default selection, whose provider a bare id belongs to.
 * @param llm - the LLM registry, absent only in a composition without providers.
 * @returns the selection this run asks for.
 */
function requestedModel(value: string, fallback: ModelSelection, llm: LlmRuntime | undefined): ModelSelection {
  const slash = value.indexOf('/')
  const provider = slash === -1 ? undefined : value.slice(0, slash)
  return provider !== undefined && llm?.listProviders().some(info => info.id === provider) === true
    ? { provider, model: value.slice(slash + 1) }
    : { provider: fallback.provider, model: value }
}

/**
 * Mount the one-shot direct driver.
 * @param ctx - plugin context carrying core services and the launcher-provided exit request.
 * @param config - validated invocation config.
 */
export function apply(ctx: Context, config: Config): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('headless-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: HeadlessIo = { stdout: internals.stdout, stderr: internals.stderr, exit }
  void start(ctx, config, io).catch((error: unknown) => { fail(io, error, config.json === true) })
}

/**
 * Answer one invocation: a list operation prints its JSON document and exits 0
 * without touching the run path; otherwise the task runs.
 * @param ctx - plugin context carrying core services.
 * @param config - validated invocation config.
 * @param io - process-facing effects.
 */
async function start(ctx: Context, config: Config, io: HeadlessIo): Promise<void> {
  // Loader siblings mount concurrently. Await the complete application so
  // scoped tools and adapters are not half-composed and every persisted
  // session is listed.
  await ctx.get('loader')?.await()
  if (config.operation === 'run') return run(ctx, config, io)
  const rows = config.operation === 'sessions' ? await listSessions(ctx) : await listModels(ctx)
  io.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
  io.exit(0)
}
