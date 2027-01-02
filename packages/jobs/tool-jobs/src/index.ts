/**
 * Model-facing `job_output`, `job_list`, and `job_kill` tools over
 * `ctx.jobs`. Loading the plugin attaches the controller required by
 * producers. It also delivers unreported completions to the owning agent:
 * injected into a busy owner's next step, or opening a turn on an idle one
 * under the default `wakeup` delivery, bounded per owner. A notice names the
 * job id and its status line; `job_output` reads the output, waits for more,
 * or extracts the complete output to a file.
 * @module @deepseek-ai/dsh-tool-jobs
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { boundContextSummary, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type { JobRead, JobSnapshot } from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { Agent } from '@deepseek-ai/dsh-agent'

export const name = 'tool-jobs'
export const inject = ['tools', 'jobs', 'systemPrompt']

/**
 * How an unreported completion reaches an owner that is already idle: `wakeup`
 * opens a turn for it, `quiet` leaves it pending until something else wakes the
 * owner. A busy owner is injected either way.
 */
export type CompletionDelivery = 'quiet' | 'wakeup'

/** Configures bounded `job_output` waits and completion-notice delivery. */
export interface Config {
  /** Wait duration applied when `job_output` sets `wait` without `timeout_ms` (default 30s). */
  waitTimeoutMs?: number
  /** Hard cap on any single wait; a larger model-supplied `timeout_ms` is clamped down to it (default 10min). */
  maxWaitTimeoutMs?: number
  /** Whether a completion opens a turn on an idle owner (default `wakeup`). */
  completionDelivery?: CompletionDelivery
  /**
   * Turns one owner may have opened by completion wakes before the next
   * notice degrades to injection, reset by any user-authored input. Absent
   * (the default) every completion wakes its idle owner — the bound is an
   * opt-in for the self-exciting chain where a woken turn starts the job
   * whose completion wakes it again.
   */
  maxConsecutiveWakes?: number
}

export const Config: z<Config> = z.object({
  waitTimeoutMs: z.number().min(1).default(30_000),
  maxWaitTimeoutMs: z.number().min(1).default(600_000),
  completionDelivery: z.union(['quiet', 'wakeup'] as const).default('wakeup'),
  maxConsecutiveWakes: z.number().min(1),
})

/** Task state safe for model-authored programs; ownership/bookkeeping fields are omitted. */
export interface PublicJobSnapshot {
  id: string
  kind: string
  label: string
  status: JobSnapshot['status']
  detail?: string
  startedAt: number
  finishedAt?: number
}

/** Shared schema for job-control outputs. */
const PUBLIC_TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    label: { type: 'string', required: true },
    status: {
      type: 'string',
      required: true,
      enum: ['running', 'stopping', 'completed', 'killed', 'failed'],
    },
    detail: { type: 'string' },
    startedAt: { type: 'integer', required: true },
    finishedAt: { type: 'integer' },
  },
} as const

/** Remove job ownership and notification bookkeeping from a registry snapshot. */
function publicJob(snapshot: JobSnapshot): PublicJobSnapshot {
  return {
    id: snapshot.id,
    kind: snapshot.kind,
    label: snapshot.label,
    status: snapshot.status,
    ...snapshot.detail !== undefined ? { detail: snapshot.detail } : {},
    startedAt: snapshot.startedAt,
    ...snapshot.finishedAt !== undefined ? { finishedAt: snapshot.finishedAt } : {},
  }
}

/**
 * Render generic status with optional producer detail.
 * @param snapshot - job state to render.
 * @returns a bracketed status line.
 */
export function statusLine(snapshot: Pick<JobSnapshot, 'status' | 'detail'>): string {
  return snapshot.detail !== undefined
    ? `[status: ${snapshot.status}, ${snapshot.detail}]`
    : `[status: ${snapshot.status}]`
}

/** True for the three terminal job statuses. */
function isTerminal(status: JobSnapshot['status']): boolean {
  return status === 'completed' || status === 'killed' || status === 'failed'
}

/**
 * Render an emitted-character count in 1024-based units.
 * @param chars - output the job has emitted so far, in ring units.
 * @returns `0 KB` below one KiB, then one decimal of the largest unit that fits.
 */
function formatEmitted(chars: number): string {
  const kb = 1024
  const mb = kb * 1024
  if (chars < kb) return '0 KB'
  if (chars < mb) return `${(chars / kb).toFixed(1)} KB`
  if (chars < mb * 1024) return `${(chars / mb).toFixed(1)} MB`
  return `${(chars / (mb * 1024)).toFixed(1)} GB`
}

/**
 * The text of a read that returned no output: what the job is doing and
 * which call would see more.
 * @param read - the registry read: the job state at read time and, for a
 *   stream job, how much it has emitted.
 * @param waitedMs - the wait budget a `wait: true` read spent while the job
 *   stayed live, or `undefined` for a non-blocking read.
 * @returns the empty-read text for a live, timed-out, or settled job.
 */
function emptyReadText(read: JobRead, waitedMs: number | undefined): string {
  const { snapshot, emittedChars } = read
  if (isTerminal(snapshot.status)) return 'no unread output.'
  if (waitedMs !== undefined) return `no new output within ${waitedMs}ms.`
  const progress = emittedChars === undefined
    ? ''
    : ` (${Math.floor((Date.now() - snapshot.startedAt) / 1000)}s elapsed, ${formatEmitted(emittedChars)} so far)`
  return `no new output since your last read${progress}; pass wait: true to block for more.`
}

const encoder = new TextEncoder()

function retainTail(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'tail', maxBytes })
  retainer.push(text)
  return retainer.finish().text
}

function retainHead(text: string, maxBytes: number): string {
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(text)
  return retainer.finish().text
}

function fitWithSuffix(
  content: string,
  suffix: string,
  maxBytes: number | undefined,
  omitted: string,
): string {
  const complete = `${content}${suffix}`
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const fixed = `${content.endsWith(omitted.trimStart()) ? '' : omitted}${suffix}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes >= maxBytes) return retainTail(fixed, maxBytes)
  return `${retainTail(content, maxBytes - fixedBytes)}${fixed}`
}

/**
 * One-line account of a settled job for the `notice` form's collapsed row.
 * @param snapshot - the settled job.
 * @returns its kind, label, and status, bounded like every notice summary.
 */
function completionSummary(snapshot: JobSnapshot): string {
  return boundContextSummary(`${snapshot.kind} ${snapshot.label} ${statusLine(snapshot)}`)
}

/**
 * Fit one completion notice to its producer's byte cap. The complete text
 * names the job and its status line; under a cap the id and the terminal
 * status outrank the producer detail, the truncation marker yields before
 * either, and a budget too small for the id keeps the head of the notice.
 * @param snapshot - the settled job.
 * @returns the model-facing notice, within `outputLimitBytes` when the producer set one.
 */
function fitCompletionNotice(snapshot: JobSnapshot): string {
  const finished = `background job ${snapshot.id} finished`
  const complete = `${finished} ${statusLine(snapshot)}.`
  const maxBytes = snapshot.outputLimitBytes
  if (maxBytes === undefined || encoder.encode(complete).byteLength <= maxBytes) return complete
  const brief = `${finished} [status: ${snapshot.status}]`
  const marked = `${brief}.\n[notice truncated]`
  if (encoder.encode(marked).byteLength <= maxBytes) return marked
  if (encoder.encode(`${brief}.`).byteLength <= maxBytes) return `${brief}.`
  return retainHead(`${finished}.`, maxBytes)
}

function rawSingleText(content: readonly ContentBlock[]): string | undefined {
  if (content.length !== 1) return undefined
  const block = content[0]
  if (block?.type !== 'text') return undefined
  return block.text
}

function boundSingleText(content: readonly ContentBlock[], maxBytes: number): ContentBlock[] | undefined {
  const text = rawSingleText(content)
  if (text === undefined) return undefined
  return [{
    type: 'text',
    text: fitWithSuffix(text, '', maxBytes, '\n[result truncated]'),
  }]
}

function visibleOutputLimit(ctx: Context, exec: ToolExecution): number | undefined {
  if (exec.name !== 'job_output' && exec.name !== 'job_kill') return undefined
  const jobId = (exec.arguments as { job_id?: unknown } | null | undefined)?.job_id
  if (typeof jobId !== 'string' || jobId.length === 0) return undefined
  return ctx.jobs.list(exec.agent).find(snapshot => snapshot.id === jobId)?.outputLimitBytes
}

/** Validate the non-empty constraint that ParameterSchemaSpec cannot express. */
function validateJobId(value: string): JobId {
  if (value.length === 0) {
    throw new Error(`invalid job_id: expected a non-empty string, got ${JSON.stringify(value)}`)
  }
  return JobId(value)
}

/** Pending presentation shared by the three generic job controls. */
function presentTaskCall(title: string, kind: 'read' | 'execute', rawInput?: string): GenericCallView {
  return { card: 'generic', title, kind, ...rawInput !== undefined ? { rawInput } : {} }
}

export function apply(ctx: Context, config: Config): void {
  const waitDefault = config.waitTimeoutMs ?? 30_000
  const waitCap = config.maxWaitTimeoutMs ?? 600_000
  const delivery = config.completionDelivery ?? 'wakeup'
  const wakeBudget = config.maxConsecutiveWakes ?? Number.POSITIVE_INFINITY

  // Turns this plugin opened on each owner since that owner last consumed
  // human input. Keyed by the exact Agent, so a same-session replacement
  // starts with a full budget.
  const spentWakes = new WeakMap<Agent, number>()
  if (waitDefault > waitCap) {
    throw new Error(`tool-jobs: waitTimeoutMs (${waitDefault}) exceeds maxWaitTimeoutMs (${waitCap})`)
  }
  // An explicit budget is a count of turns: a fraction never names a turn.
  // The default is unbounded — every completion wakes its idle owner — with
  // the optional setting as the opt-in bound for runaway chains.
  if (wakeBudget !== Number.POSITIVE_INFINITY && !Number.isSafeInteger(wakeBudget)) {
    throw new Error(`tool-jobs: maxConsecutiveWakes (${wakeBudget}) must be a whole number of turns`)
  }
  // Nothing spends the budget under quiet delivery, so nothing needs to refill it.
  if (delivery === 'wakeup') {
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      // Claiming is the point the human's input actually enters a step; a notice
      // this plugin itself queued must not refill the budget it just spent.
      if (message.source.kind === 'user') spentWakes.delete(agent)
    })
  }

  const outputLimits = new WeakMap<ToolExecution, number>()
  ctx.on('tools/pre-execute', (exec, next) => {
    const maxBytes = visibleOutputLimit(ctx, exec)
    if (maxBytes !== undefined) outputLimits.set(exec, maxBytes)
    return next()
  }, { prepend: true })
  const finalizeTaskContent: NonNullable<ToolDefinition['finalizeContent']> = (exec, result) => {
    const maxBytes = outputLimits.get(exec) ?? visibleOutputLimit(ctx, exec)
    outputLimits.delete(exec)
    if (maxBytes === undefined) return undefined
    if (exec.name === 'job_output' && !result.isError) {
      // This definition owns and schema-validates the canonical value. Preserve
      // its output/status split only while policy left the default rendering intact.
      const value = result.value as unknown as { text: string; job: PublicJobSnapshot }
      const content = value.text.endsWith('\n') ? value.text.slice(0, -1) : value.text
      const suffix = `\n${statusLine(value.job)}`
      if (rawSingleText(result.content) === `${content}${suffix}`) {
        return [{
          type: 'text',
          text: fitWithSuffix(content, suffix, maxBytes, '\n[output truncated]'),
        }]
      }
    }
    return boundSingleText(result.content, maxBytes)
  }

  // Producers may start work only while a controller is attached.
  ctx.jobs.attachController('tool-jobs')

  // Cross-call guidance follows the shell sections and excludes subagent
  // Session ids, which are managed by the subagent/session controls.
  ctx.systemPrompt.section({
    name: 'tool:jobs',
    order: 106,
    tools: ['job_output', 'job_list', 'job_kill'],
    text: 'Track every background job id returned by bash, pwsh, or terminal_send. These ids are not subagent Session ids: never pass a subagent Session id to job_output, job_list, or job_kill. '
      + 'You are notified in-session when a job finishes; the notice names only the job id and its status — read the output with job_output. '
      + 'Do not busy-poll or sleep on one; keep working on independent steps and do not duplicate a running job\'s work. '
      + 'Before giving a final answer, collect every still-relevant shell or terminal job with job_output '
      + '(set wait: true only when you are genuinely blocked on it; set extract: true when a delta was truncated or you need all of the output — '
      + 'it writes the complete output to a file you read in pages), and job_kill jobs that stopped mattering.',
  })

  // Use the exact lifecycle owner; reusable ids could resolve to a replacement.
  // A busy owner is injected: the notice waits in its next-step inbox, which
  // the turn cannot close over, so jobs settling together cost one step. An
  // idle owner is woken instead, because an unclaimed notice is a completion
  // the model never learns about. Either way, disposal before the claim
  // discards it with the owner, and teardown settlements arrive `reported`.
  //
  // The registry routes each settlement to the listeners its owner's scope
  // chain reaches, so a mount under one preset never sees another preset's
  // agents; this listener owns delivery, not the choice of whom to deliver to.
  ctx.jobs.onJobDone((snapshot, owner) => {
    if (snapshot.reported || owner === undefined) return
    const message = createUserMessage({
      content: [{
        type: 'text',
        text: fitCompletionNotice(snapshot),
      }],
      source: {
        kind: 'plugin',
        plugin: 'tool-jobs',
        form: 'notice',
        summary: completionSummary(snapshot),
        subject: { kind: 'job', id: snapshot.id },
      },
    })
    const spent = spentWakes.get(owner) ?? 0
    if (delivery === 'wakeup' && owner.status === 'idle' && spent < wakeBudget) {
      spentWakes.set(owner, spent + 1)
      owner.followup(message)
      return
    }
    owner.inject(message)
  })

  ctx.tools.register(defineTool({
    name: 'job_output',
    sdk: {
      module: 'jobs', name: 'output',
      overview: 'For background commands, list jobs, collect output by job ID or stop a running job.',
      guide: "Returns `{ text, job }`: the job's output since the previous read, and its status. "
        + 'Non-blocking unless `wait: true`, which blocks up to `timeout_ms` (30000 ms by default); '
        + 'a wait that ends first returns with the job still `running` and leaves it alive, so wait again or pass a larger `timeout_ms` instead of polling. '
        + '`extract: true` writes the complete output to a file and returns its path. '
        + 'Job ids come from bash, pwsh, or terminal tools, never from a subagent Session id.',
    },
    description: 'Read a shell or terminal background job. Subagent Session ids are not valid here. Stream jobs return only output since the previous read; '
      + 'final-output jobs return their result after settlement. Every response ends with '
      + `\`[status: ...]\`. Reads are non-blocking unless \`wait: true\`, which waits up to ${waitDefault} ms by default and at most ${waitCap} ms.`,
    // A timed-out wait returns job state rather than a TOOL_TIMEOUT error, so
    // this tool owns its deadline instead of using ToolDefinition.timeoutMs.
    parameters: {
      job_id: { type: 'string', required: true, description: 'Job id returned by bash, pwsh, terminal_send, or another job-producing tool; do not use a subagent Session id.' },
      wait: { type: 'boolean', description: 'Block until the job reaches a terminal status or the timeout expires. A timed-out wait returns [status: running] and leaves the job alive.' },
      timeout_ms: { type: 'number', description: `Max wait in milliseconds (only meaningful with wait: true). Defaults to ${waitDefault} ms; at most ${waitCap} ms, a higher value is capped.` },
      extract: {
        type: 'boolean' as const,
        description: 'Write the job\'s complete output so far (stdout, then stderr) to a text file and return its path instead of a delta. '
          + 'Progress-bar redraws collapse to their final line. The file is an ordinary text file you read in pages; '
          + 'the job\'s read cursor is untouched, so this works on a running job and can be repeated.',
      },
    },
    finalizeContent: finalizeTaskContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          job: { ...PUBLIC_TASK_SCHEMA, required: true },
          extraction: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              lines: { type: 'integer', required: true },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.text}${value.text.endsWith('\n') ? '' : '\n'}${statusLine(value.job)}`,
      }],
      presentationMeta: (_args, value) => {
        const state = { status: value.job.status, ...value.job.detail !== undefined ? { detail: value.job.detail } : {} }
        const { extraction } = value
        return extraction === undefined
          ? { kind: 'read', jobId: value.job.id, text: value.text, ...state }
          : { kind: 'extract', jobId: value.job.id, path: extraction.path, bytes: extraction.bytes, lines: extraction.lines, ...state }
      },
    },
    async execute(args, exec) {
      const id = validateJobId(args.job_id)
      if (args.extract === true) {
        const extraction = await ctx.jobs.extractOutput(id, exec.agent, exec.signal)
        return {
          text: `complete output extracted to ${extraction.path} (${extraction.lines} lines, ${extraction.bytes} bytes).`,
          job: publicJob(ctx.jobs.get(id, exec.agent)),
          extraction,
        }
      }
      const waitedMs = args.wait === true ? Math.min(args.timeout_ms ?? waitDefault, waitCap) : undefined
      if (waitedMs !== undefined) {
        await ctx.jobs.wait(id, waitedMs, exec.agent, exec.signal)
      }
      const read = ctx.jobs.read(id, exec.agent)
      return { text: read.text.length > 0 ? read.text : emptyReadText(read, waitedMs), job: publicJob(read.snapshot) }
    },
    presentCall: args => presentTaskCall(`Read output from background job ${args.job_id}`, 'read', args.job_id),
  }))

  ctx.tools.register(defineTool({
    name: 'job_list',
    sdk: {
      module: 'jobs', name: 'list',
      guide: 'Returns the shell and terminal background jobs of this session, running and finished, as `{ id, kind, label, status }` records.',
    },
    description: 'List your shell and terminal background jobs (running and finished) with their ids, kinds, and statuses. Subagent Sessions are managed separately and do not appear here.',
    parameters: {},
    // Listing reads a status snapshot and consumes no output cursor or completion notice.
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'array', items: PUBLIC_TASK_SCHEMA },
      render: (_args, jobs) => [{
        type: 'text',
        text: jobs.length === 0
          ? '(no background jobs)'
          : jobs.map(t => `${t.id} [${t.kind}] ${t.status} — ${t.label}`).join('\n'),
      }],
    },
    execute(_args, exec) {
      // A foreground command's record belongs to the tool call that ran it.
      const jobs = ctx.jobs.list(exec.agent).filter(snapshot => snapshot.foreground !== true)
      return Promise.resolve(jobs.map(publicJob))
    },
    presentCall: () => presentTaskCall('List background jobs', 'read'),
  }))

  ctx.tools.register(defineTool({
    name: 'job_kill',
    sdk: {
      module: 'jobs', name: 'kill',
      guide: 'Requests cancellation of a running job and returns `{ outcome, job }` at once; the job settles as killed once its work stops.',
    },
    description: 'Request cancellation of a running shell or terminal background job by job id. Subagent Sessions are managed separately and must not be passed here. Returns immediately; the job settles as killed once its work actually stops.',
    parameters: {
      job_id: { type: 'string', required: true, description: 'Job id returned by bash, pwsh, terminal_send, or another job-producing tool; do not use a subagent Session id.' },
      reason: { type: 'string', description: 'Optional short reason, recorded in the log and forwarded to the job.' },
    },
    finalizeContent: finalizeTaskContent,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          outcome: {
            type: 'string',
            required: true,
            enum: ['cancellation-requested', 'already-finished'],
          },
          job: { ...PUBLIC_TASK_SCHEMA, required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.outcome === 'already-finished'
          ? `job ${value.job.id} had already finished ${statusLine(value.job)}`
          : `requested cancellation of job ${value.job.id}`,
      }],
    },
    execute(args, exec) {
      const id = validateJobId(args.job_id)
      const result = ctx.jobs.kill(id, exec.agent, args.reason === undefined ? {} : { reason: args.reason })
      // A snapshot describes current state without consuming pending output.
      const snapshot = publicJob(ctx.jobs.get(id, exec.agent))
      return Promise.resolve({
        outcome: result === 'already-finished' ? 'already-finished' as const : 'cancellation-requested' as const,
        job: snapshot,
      })
    },
    presentCall: args => presentTaskCall(`Kill background job ${args.job_id}`, 'execute', args.job_id),
  }))
}
