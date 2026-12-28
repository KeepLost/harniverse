/**
 * @deepseek-ai/dsh-headless — one-shot direct Agent driver. The bundle patch
 * rides over dsh-base without Host, HTTP, or browser plugins; this runner
 * creates or resumes one Agent through the core registry, drives the task to
 * quiescence, flushes its Session, reports the result, and exits.
 *
 * @module @deepseek-ai/dsh-headless
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type { Agent, ModelSelection, ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
// Empty type imports carry the loader Context merge for the settlement await
// and the cmdline Context merge for the appExit host value.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-model-policy'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import { readTask, TaskError } from './input.ts'
import { answer, reportEvent, shellExitCode, type HeadlessIo } from './output.ts'
import type { HeadlessStartupValues } from './startup.ts'
import type {} from '@deepseek-ai/dsh-tools'
import { effectiveCwd } from '@deepseek-ai/dsh-working-directory'

/** Stable Cordis plugin name. */
export const name = 'headless-runner'

/** Core services required before the one-shot turn can start. */
export const inject = ['agentDefaultModel', 'agents', 'sessions', 'sandboxPolicy', 'approval', 'modelPolicy']

/** Plugin config: the task resolved from this app's injected provider service. */
export type Config = HeadlessStartupValues

export const Config: z<Config> = z.object({
  task: z.string().required(),
  json: z.boolean(),
  progress: z.boolean(),
  sessionId: z.string(),
})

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

/** Report an unexpected direct-driver failure and request a failing exit. */
function fail(io: HeadlessIo, error: unknown, json: boolean): void {
  const message = error instanceof Error ? error.message : String(error)
  if (json) io.stdout.write(`${JSON.stringify({ type: 'error', code: error instanceof TaskError ? 'INVALID_TASK' : 'RUN_FAILED',
    message: error instanceof TaskError ? message : 'Headless run failed' })}\n`)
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
 * Drive one exclusive local task and request process exit.
 * @param ctx - plugin context carrying the Agent, default model, Session, and launcher IO services.
 * @param config - one-shot input and output options.
 * @param io - process-facing effects.
 */
async function run(ctx: Context, config: Config, io: HeadlessIo): Promise<void> {
  // Loader siblings mount concurrently. Await the complete application before
  // creating an Agent so its scoped tools and adapters are not half-composed.
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  // Early process shutdown can dispose the tree while settlement is pending.
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return

  const task = await readTask(config.task, process.stdin, process.stdin.isTTY)
  ctx.sandboxPolicy.limitWrites()
  ctx.approval.suspendApprovals()
  const cwd = process.cwd()
  const resumed = config.sessionId !== undefined
  const id = SessionId(config.sessionId ?? `session-${randomUUID()}`)
  if (resumed && (agents.get(id) !== undefined || sessions.get(id) !== undefined)) throw new TaskError('session already active')
  let selection: ModelSelection = defaultModel.currentSelection()
  const setup = (agentCtx: Context): void => {
    if (resumed) {
      const subject = agentCtx.agent
      if (subject === undefined) throw new Error('headless resume requires an agent scope')
      checkResume(subject, cwd)
      selection = subject.session.requestHeader()?.config ?? selection
    }
    const selected: ModelSelectionRef = { current: selection, assembled: undefined }
    installModelSelection(agentCtx, selected)
  }
  const agentOptions = { provider: selection.provider, model: selection.model }
  const { agent } = resumed ? await agents.resume({ resumeSessionId: id, agentOptions, setup })
    : await agents.create({ sessionId: id, meta: { cwd }, agentOptions, setup })
  await agent.whenIdle()
  if (resumed) checkResume(agent, cwd)
  const profile = ctx.modelPolicy.initialize(agent.session)
  if (!ctx.modelPolicy.allowsConcrete(profile, selection)) throw new TaskError('model is not permitted by the session profile')
  const mode = ctx.sandboxPolicy.resolve({ session: agent.session }).mode
  const emit = (row: { type: string; [key: string]: unknown }, progress?: string): void => {
    if (config.json) io.stdout.write(`${JSON.stringify(row)}\n`)
    if (config.progress && progress !== undefined) io.stderr.write(`dsh: ${progress}\n`)
  }
  emit({ type: 'session', sessionId: id, resumed, provider: selection.provider, model: selection.model, mode }, `session ${id} (${mode})`)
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
  try {
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: task }],
      source: { kind: 'user', origin: { channel: 'cli' } },
    }))
    await settle(ctx, agent)
    await sessions.flush(agent.session)
  } finally {
    offTool()
    offEvent()
    offError()
  }
  if (failedAt >= 0) throw new Error('agent failed without a terminal event')
  const outcome = summarize(agent.session.eventsFrom(firstSeq))
  const reason = outcome.reason === undefined ? null : { kind: outcome.reason.kind,
    code: outcome.reason.kind === 'error' ? outcome.reason.error.code : undefined }
  emit({ type: 'final', sessionId: id, reason, text: outcome.text }, reason?.kind ?? 'incomplete')
  if (!config.json) io.stdout.write(outcome.text + '\n')
  if (outcome.reason?.kind === 'error') {
    io.stderr.write(`dsh: ${outcome.reason.error.code}: ${outcome.reason.error.message}\n`)
  }
  io.exit(outcome.reason?.kind === 'completed' ? 0 : 1)
}

/**
 * Mount the one-shot direct driver.
 * @param ctx - plugin context carrying core services and the launcher-provided exit request.
 * @param config - validated task config.
 */
export function apply(ctx: Context, config: Config): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('headless-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: HeadlessIo = { stdout: internals.stdout, stderr: internals.stderr, exit }
  void run(ctx, config, io).catch((error: unknown) => { fail(io, error, config.json === true) })
}
