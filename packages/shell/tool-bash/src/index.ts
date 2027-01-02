/**
 * Model-facing Consumer of the `ctx.shell` capability seam. Background calls
 * register process handles with `ctx.jobs`; their work uses job cancellation
 * rather than the tool-call signal after an id is returned.
 *
 * TODO(permissions): deployment policy belongs in `tools/pre-execute` and
 * sandboxing executors; see docs/architecture.md § Where new behavior goes.
 * @module @deepseek-ai/dsh-tool-bash
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { defineTool, TOOL_ABORTED, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, TerminalCallView, ToolExecution, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-shell-env'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { ESCALATION_TARGETS, approveEscalation, canonicalPath, normalizeRedundantEscalation, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { DSH_ENV_PREFIX, defaultShellName } from '@deepseek-ai/dsh-shell'
import type { ShellBackendSelection, ShellExecutor, ShellProcess, ShellRunResult, ShellTimeoutLimits } from '@deepseek-ai/dsh-shell'
import { effectiveCwd } from '@deepseek-ai/dsh-working-directory'
import { isHumanStop, processHooks, processJob, tolerate } from './background.ts'
import type { ProcessHooks } from './background.ts'
import { runPromotableForeground } from './promotable.ts'
import { parseExitStatus, renderResult } from './render.ts'

/** Structural face of the session-shell service, when the composition carries it. */
interface SessionShellFace {
  dispatchTarget(agent: Agent): { entryId: string; stack: 'bash' | 'pwsh'; executablePath: string | undefined } | undefined
}

/** The job record of one foreground command while it runs. */
interface ForegroundRecord {
  jobId: JobId
  hooks: ProcessHooks
}

export const name = 'tool-bash'
export const inject = ['tools', 'shell', 'systemPrompt', 'shellEnv']

/** Configuration for the bash tool. */
export interface Config {
  /** Expose `run_in_background` (default true); disabled calls are also rejected. */
  enableRunInBackground?: boolean
  /**
   * Keep an explicitly timed-out foreground command running as a background
   * job and return its id instead of killing it (default true). The command
   * then settles through the ordinary job completion notice.
   */
  promoteOnTimeout?: boolean
}

/** Runtime configuration schema for the bash tool plugin. */
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(true),
  promoteOnTimeout: z.boolean().default(true),
})

/** Parsed tool args; execute validates value constraints absent from ParameterSchemaSpec. */
interface BashToolArgs {
  command: string
  description: string
  timeoutMs?: number
  workdir?: string
  run_in_background?: boolean
  sandbox_permissions?: string
  justification?: string
}

/** Which optional argument groups the registered schema advertises in this composition. */
interface AdvertisedArgs {
  /** `sandbox_permissions` and `justification`; advertised only with a sandboxing executor. */
  escalation: boolean
  /** `run_in_background`; advertised unless `enableRunInBackground: false`. */
  background: boolean
}

/**
 * Reject arguments the schema does not advertise. Schema validation checks
 * advertised keys only, so these still reach `execute`; the model fixes the call
 * by dropping them, which makes them argument errors. Runs before escalation
 * pairing checks, approval, and working-directory setup.
 * @param args - the call's arguments.
 * @param advertised - the argument groups this composition advertises.
 */
function rejectUnadvertisedArgs(
  args: { sandbox_permissions?: string; justification?: string; run_in_background?: boolean },
  advertised: AdvertisedArgs,
): void {
  if (!advertised.escalation && (args.sandbox_permissions !== undefined || (args.justification ?? '').trim() !== '')) {
    throw new ToolArgsError(['sandbox_permissions and justification are not available in this composition (no sandboxing executor to escalate)'])
  }
  if (!advertised.background && args.run_in_background === true) {
    throw new ToolArgsError(['run_in_background is disabled for this deployment (enableRunInBackground: false)'])
  }
}

function validateBashArgs(args: BashToolArgs, advertised: AdvertisedArgs): void {
  if (args.command.trim().length === 0) {
    throw new ToolArgsError(['invalid command: expected a non-empty string'])
  }
  if (args.description.trim().length === 0) {
    throw new ToolArgsError(['invalid description: expected a non-empty string'])
  }
  if (args.timeoutMs !== undefined && (!Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0)) {
    throw new ToolArgsError([`invalid timeoutMs: expected a positive number, got ${JSON.stringify(args.timeoutMs)}`])
  }
  rejectUnadvertisedArgs(args, advertised)
  // A blank justification without a requested mode is an omitted reason, not a
  // malformed escalation; a non-empty reason still requires its mode.
  const justification = args.sandbox_permissions === undefined && args.justification?.trim() === ''
    ? undefined
    : args.justification
  validateEscalationArgs(args.sandbox_permissions, justification)
}

/**
 * The live timeout limits an executor reports, or `undefined` for a stand-in executor that carries no such member.
 * @param executor - the executor serving this tool's requests.
 * @param family - the shell family this tool drives.
 * @returns the live default and maximum timeout in milliseconds, when reported.
 */
function reportedLimits(executor: ShellExecutor, family: ShellBackendSelection): ShellTimeoutLimits | undefined {
  return (executor as Partial<ShellExecutor>).timeoutLimits?.(family)
}

function timeoutMsDescription(
  limits: ShellTimeoutLimits | undefined,
  promoteOnTimeout: boolean,
  backgroundEnabled: boolean,
): string {
  const bounds = limits !== undefined
    ? `Foreground timeout in milliseconds (defaults to ${limits.defaultMs} ms; at most ${limits.maxMs} ms; higher values are capped).`
    : 'Foreground timeout in milliseconds (uses the executor\'s configured default and maximum; higher values are capped).'
  const expiry = promoteOnTimeout
    ? ' Without timeoutMs, the command is killed at the default limit and the result reports a timeout; with an explicit timeoutMs, the command is not killed on expiry — it keeps running as a background job and the call returns its job id (collect with job_output, stop with job_kill).'
    : ' On expiry, whether timeoutMs is omitted or explicit, the command is killed and the result reports a timeout.'
  const maxRef = limits !== undefined ? `${limits.maxMs} ms` : 'the configured maximum'
  const control = backgroundEnabled
    ? ` Pass any positive number up to ${maxRef} for a custom limit, or set run_in_background: true for no limit.`
    : ` Pass any positive number up to ${maxRef} for a custom limit.`
  return bounds + expiry + control
}

function timeoutGuidance(
  limits: ShellTimeoutLimits | undefined,
  promoteOnTimeout: boolean,
  backgroundEnabled: boolean,
): string {
  const bounds = limits !== undefined
    ? `Foreground calls default to ${limits.defaultMs} ms and accept any positive \`timeoutMs\` up to ${limits.maxMs} ms (higher values are capped). `
    : 'Foreground calls use the executor\'s configured default timeout and accept any positive `timeoutMs` up to its configured maximum (higher values are capped). '
  const expiry = promoteOnTimeout
    ? 'Without `timeoutMs`, a command that exceeds the default limit is killed and the result reports a timeout; with an explicit `timeoutMs`, an expired command is not killed — it keeps running as a background job and the call returns its job id (collect with `job_output`, stop with `job_kill`). '
    : 'On expiry, whether `timeoutMs` is omitted or explicit, the command is killed and the result reports a timeout. '
  const background = backgroundEnabled
    ? 'Set `run_in_background: true` for long-running commands with no timeout limit: the call returns a job id immediately; read its output with `job_output` and stop it with `job_kill`.'
    : 'Background execution is not available; long-running commands must finish within the timeout.'
  return bounds + expiry + background
}

function bashDescription(
  backgroundEnabled: boolean,
  escalationModes: readonly SandboxMode[],
  limits: ShellTimeoutLimits | undefined,
  promoteOnTimeout: boolean,
): string {
  const omitTimeout = limits !== undefined
    ? `\`timeoutMs\` only for commands expected to finish within the ${limits.defaultMs} ms default; never send empty-string placeholders. `
    : '`timeoutMs` only for commands expected to finish within the executor\'s configured default timeout; never send empty-string placeholders. '
  // The executor runs the platform's default POSIX shell: zsh on macOS, bash elsewhere.
  const shellName = defaultShellName()
  const base = `Execute a ${shellName} command (\`${shellName} -c\`) and return its stdout/stderr. `
    + 'Each call runs in a fresh shell: no state (cwd, variables, functions) persists between calls — '
    + 'pass `workdir` instead of using `cd`. Use the smallest valid argument object: send required fields and only optional fields that change this call; '
    + 'omit `workdir` for the session workspace, '
    + (backgroundEnabled ? '`run_in_background` for foreground calls, and ' : '')
    + omitTimeout
    + 'Non-zero exits are reported as `[exit code: N]`. '
    + `Current harness environment facts are exposed through managed \`$${DSH_ENV_PREFIX}*\` variables; inspect them when needed. `
    + 'Commands may run under a file sandbox; a blocked file operation is reported as `[sandbox: file access denied under <mode> mode]` — a policy denial, not a bug in the command; do not retry another way. '
    + 'Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. '
    + 'Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. '
    + 'An unset variable expands to an empty string, so guard variables in such paths with `${VAR:?}`. '
    + timeoutGuidance(limits, promoteOnTimeout, backgroundEnabled)
  if (escalationModes.length === 0) return base
  return base + ' Attempting a command the sandbox may deny is safe and expected: run it and read the '
    + 'marker rather than assuming the denial. When a command is denied and a wider mode would let it '
    + 'succeed, escalate immediately in the same turn — the one sanctioned exception to a denial: retry '
    + 'the exact same command once with `sandbox_permissions` (the narrowest wider mode that suffices) '
    + 'plus a one-sentence `justification`. For ordinary calls, omit both escalation fields; the enum lists '
    + 'possible targets, not a default, so never send the current or a narrower mode. `justification` must '
    + 'be non-empty — never send `""`. Do not detour through chat to ask permission first — the '
    + 'approval prompt raised by that retry is how the user consents. If the session states approval '
    + 'prompts are disabled, there is no exception: a denial is final — do not set `sandbox_permissions`. '
    + 'Never escalate speculatively: ground the request in a real denial — normally the one this command '
    + 'just hit; escalating up front is fine only when this session already denied the same access. '
    + 'A rejected escalation is final for that command — stop and explain, never work around '
    + 'it — but it does not forbid attempting or escalating other commands later.'
}

/**
 * How a program uses the shell tool: the results it branches on and the
 * mistakes to avoid, for the SDK declaration of a session that reaches the
 * tool through programs only.
 * @param shellName - the platform shell the executor runs.
 * @param backgroundEnabled - whether `run_in_background` is offered.
 * @param limits - the foreground timeout bounds, when the executor declares them.
 * @param promoteOnTimeout - whether an explicitly timed-out command continues as a job.
 * @returns the guide shown beside the declaration.
 */
function bashGuide(
  shellName: string,
  backgroundEnabled: boolean,
  limits: ShellTimeoutLimits | undefined,
  promoteOnTimeout: boolean,
): string {
  return `Runs one \`${shellName} -c\` command and returns \`{ kind: 'foreground', exitCode, timedOut, stdout: { text, truncated, spillPath? }, stderr }\`: `
    + 'check `exitCode` before building on a result. Each call is a fresh shell, so pass `workdir` instead of `cd`. '
    + 'Long output keeps its tail; if `truncated`, check `spillPath` for the rest. '
    + (backgroundEnabled ? '`run_in_background: true` returns `{ kind: \'background\', jobId }` at once: collect that job with `tools.jobs.output` before the final answer. ' : '')
    + (limits !== undefined
      ? `Without \`timeoutMs\` a command is killed at ${limits.defaultMs} ms and reports \`timedOut: true\`; `
        + (promoteOnTimeout
          ? 'with an explicit `timeoutMs` an expired command keeps running and the result is `{ kind: \'timeout-background\', jobId }`. '
          : 'with an explicit `timeoutMs` the limit is raised and an expired command is killed the same way. ')
      : '')
    + 'Send only the fields that change this call.'
}

/**
 * Present foreground calls as terminals and background starts as generic cards.
 * The command remains the title on both paths; foreground cwd is passed through
 * for the bridge to resolve, while background descriptions remain card content.
 */
type BashCallArgs = { command: string; description: string; workdir?: string; run_in_background?: boolean }

function presentBashCall(args: BashCallArgs): GenericCallView | TerminalCallView {
  if (args.run_in_background === true) {
    return {
      card: 'generic',
      title: args.command,
      kind: 'execute',
      rawInput: args.command,
      content: [{ type: 'text', text: args.description }],
    }
  }
  return {
    card: 'terminal',
    title: args.command,
    description: args.description,
    ...args.workdir !== undefined ? { cwd: args.workdir } : {},
  }
}

/**
 * Present completed foreground output as a terminal; background acknowledgements
 * and execution errors use generic fenced output without an exit-status pill.
 */
function presentBashResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  const block = result.content.length === 1 ? result.content[0] : undefined
  if (block === undefined || block.type !== 'text') return undefined
  const raw = block.text
  const isBackground = typeof args === 'object' && args !== null && (args as { run_in_background?: unknown }).run_in_background === true
  // Background acknowledgements and errors have no terminal exit status.
  if (isBackground || result.isError) {
    return { card: 'generic', content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }] }
  }
  // The exit marker becomes the card's exit pill, so it leaves the output body.
  const { body, ...exit } = parseExitStatus(raw)
  return { card: 'terminal', output: body, ...exit }
}

/**
 * Resolve an explicit workdir first, making a relative one session-workspace-relative;
 * otherwise use the filesystem identity of the session cwd and leave executor
 * defaulting as the fallback. A resolved sandbox-policy root wins so workdir
 * and confinement use the exact same per-call identity.
 */
function resolveWorkdir(
  modelWorkdir: string | undefined,
  exec: { agent?: Agent },
  policyWorkspaceRoot?: string,
): string | undefined {
  const effective = effectiveCwd(exec.agent)
  const sessionCwd = policyWorkspaceRoot ?? (effective === undefined ? undefined : canonicalPath(effective))
  if (modelWorkdir === undefined) return sessionCwd
  if (sessionCwd !== undefined && !isAbsolute(modelWorkdir)) {
    return resolvePath(sessionCwd, modelWorkdir)
  }
  return modelWorkdir
}

/**
 * Detach the executor DTO from readonly Service Definition types into plain
 * JSON data, closing it with whether a human stopped the command.
 * @param result - the settled foreground run.
 * @param stopped - whether the command's job record reports a human stop.
 * @returns the canonical `foreground` value the output schema validates.
 */
function canonicalBashResult(result: ShellRunResult, stopped: boolean) {
  const output = (stream: ShellRunResult['stdout']) => ({
    text: stream.text,
    truncated: stream.truncated,
    ...stream.spillPath !== undefined ? { spillPath: stream.spillPath } : {},
    ...stream.spillPaths !== undefined ? { spillPaths: [...stream.spillPaths] } : {},
  })
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    stopped,
    timeoutMs: result.timeoutMs,
    stdout: output(result.stdout),
    stderr: output(result.stderr),
    ...result.sandbox !== undefined ? {
      sandbox: {
        mode: result.sandbox.mode,
        denied: result.sandbox.denied,
        ...result.sandbox.enforcement !== undefined ? { enforcement: result.sandbox.enforcement } : {},
        ...result.sandbox.runnerFailed !== undefined ? { runnerFailed: result.sandbox.runnerFailed } : {},
      },
    } : {},
  }
}

/** Canonical background-handle properties shared by the bash output union. */
const BACKGROUND_OUTPUT_PROPERTIES = {
  kind: { type: 'string', required: true, const: 'background' },
  jobId: { type: 'string', required: true },
} as const

/** Configured deployment of the resource governor, read structurally so this tool never hard-depends on it. */
interface GovernorCollaborator {
  limitsFor(sessionId: string): { maxMemoryBytes?: number } | undefined
  breachFor(commandId: string): import('./render.ts').GovernorBreachInfo | undefined
}

export function apply(ctx: Context, config: Config = {}): void {
  const backgroundEnabled = config.enableRunInBackground ?? true
  const promoteOnTimeout = config.promoteOnTimeout !== false
  const timeoutLimits = reportedLimits(ctx.shell, 'bash')
  const defaultMode = ctx.shell.sandboxMode
  const escalationModes: readonly SandboxMode[] = defaultMode === undefined ? [] : ESCALATION_TARGETS
  const sandboxPolicy: SandboxPolicyService | undefined = defaultMode === undefined ? undefined : ctx.get('sandboxPolicy')
  if (defaultMode !== undefined && sandboxPolicy === undefined) {
    throw new Error('tool-bash: the mounted bash executor confines but ctx.sandboxPolicy is missing')
  }
  // Optional governor: stamps spawn limits and reports quota breaches; absent
  // means unmetered commands (the structural read keeps this plugin decoupled).
  const governor = ctx.get('governor') as GovernorCollaborator | undefined
  /** One diagnostic line for a job-registry interaction that failed on a command's behalf. */
  const warn = (message: string): void => {
    ctx.logger.warn(message)
  }
  /**
   * Resolve the complete standing policy for this call when a confining executor is mounted: the session's,
   * or the enclosing execution's approved grant for a nested call.
   */
  const resolveSandboxPolicy = (exec: ToolExecution): SandboxExecutionPolicy | undefined =>
    sandboxPolicy?.resolve({
      ...exec.agent === undefined ? {} : { session: exec.agent.session },
      ...exec.parent === undefined ? {} : { parent: exec.parent },
    })

  /**
   * Resolve a sandbox-escalation request through `ctx.approval` BEFORE
   * anything executes, delegating the shared fail-closed sequence (strict
   * widening, channel resolution, outcome mapping) to
   * {@link approveEscalation}. This tool contributes only the approval
   * ingredients; {@link validateBashArgs} has already rejected the fields when
   * no sandboxing executor advertises them. The shared policy resolver is
   * required whenever the executor advertises confinement, so a split
   * composition fails at tool-plugin load.
   */
  const approveBashEscalation = (
    mode: string,
    justification: string,
    exec: ToolExecution,
    standingPolicy: SandboxExecutionPolicy | undefined,
  ): Promise<SandboxMode> => {
    const effectiveMode = (standingPolicy as SandboxExecutionPolicy).mode
    return approveEscalation(
      { requestedMode: mode, justification, effectiveMode, subject: 'command' },
      {
        approver: ctx.get('approval'),
        agent: exec.agent,
        callId: exec.callId,
        toolName: 'bash',
        signal: exec.signal,
      },
    )
  }

  // Cross-call guidance belongs in the prompt rather than one-call schema prose.
  ctx.systemPrompt.section({
    name: 'tool:bash',
    order: 105,
    tools: ['bash'],
    text: 'Check the [exit code: N] marker on every bash result; investigate failures before moving on. '
      + 'Omit optional arguments that do not change this call.'
      + (escalationModes.length > 0 ? ' On ordinary calls, omit both sandbox_permissions and justification; include them only for a denied command retried in a strictly wider mode with a non-empty reason.' : ''),
  })

  ctx.tools.register(defineTool({
    name: 'bash',
    sdk: {
      module: 'shell',
      overview: 'To run workspace commands, execute a shell and check its output and exit status.',
      parameters: {
        description: 'Summarize the command in 5–10 words.',
        timeoutMs: 'Foreground time limit in milliseconds, capped by the configured maximum.',
        run_in_background: 'Return a job ID immediately. No command timeout applies.',
      },
      guide: bashGuide(defaultShellName(), backgroundEnabled, timeoutLimits, promoteOnTimeout),
    },
    description: bashDescription(backgroundEnabled, escalationModes, timeoutLimits, promoteOnTimeout),
    parameters: {
      command: { type: 'string', required: true, description: 'The bash command to execute.' },
      description: {
        type: 'string',
        required: true,
        description: 'Clear, concise description of what this command does in active voice, '
          + '5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; '
          + '"git status" → "Show working tree status"; "npm install" → "Install package dependencies".',
      },
      timeoutMs: { type: 'number', description: timeoutMsDescription(timeoutLimits, promoteOnTimeout, backgroundEnabled) },
      workdir: { type: 'string', description: 'Working directory for this command. Defaults to the session workspace; a relative path is resolved against it.' },
      ...backgroundEnabled ? {
        run_in_background: { type: 'boolean' as const, description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.' },
      } : {},
      ...escalationModes.length > 0 ? {
        sandbox_permissions: {
          type: 'string' as const,
          enum: [...escalationModes],
          description: 'Omit for ordinary calls. Set only when retrying the exact same command after a sandbox denial, using the narrowest strictly wider mode; never send the current or a narrower mode.',
        },
        justification: {
          type: 'string' as const,
          description: 'Omit unless sandbox_permissions is present. Then provide one non-empty sentence explaining why this exact retry needs wider access; never send an empty string.',
        },
      } : {},
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: BACKGROUND_OUTPUT_PROPERTIES,
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'timeout-background' },
              jobId: { type: 'string', required: true },
              timeoutMs: { type: 'number', required: true },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'foreground' },
              exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
              signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
              timedOut: { type: 'boolean', required: true },
              aborted: { type: 'boolean', required: true },
              stopped: { type: 'boolean', required: true },
              timeoutMs: { type: 'number', required: true },
              stdout: {
                type: 'object',
                additionalProperties: false,
                required: true,
                properties: {
                  text: { type: 'string', required: true },
                  truncated: { type: 'boolean', required: true },
                  spillPath: { type: 'string' },
                  spillPaths: { type: 'array', items: { type: 'string' } },
                },
              },
              stderr: {
                type: 'object',
                additionalProperties: false,
                required: true,
                properties: {
                  text: { type: 'string', required: true },
                  truncated: { type: 'boolean', required: true },
                  spillPath: { type: 'string' },
                  spillPaths: { type: 'array', items: { type: 'string' } },
                },
              },
              sandbox: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  mode: { type: 'string', required: true },
                  denied: { type: 'boolean', required: true },
                  enforcement: { type: 'string' },
                  runnerFailed: { type: 'boolean' },
                },
              },
              governor: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  killed: { type: 'string', required: true },
                  peakBytes: { type: 'number' },
                  limitBytes: { type: 'number' },
                },
              },
            },
          },
        ],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.kind === 'background'
          ? `started background job ${value.jobId}`
          : value.kind === 'timeout-background'
            ? `timed out after ${value.timeoutMs}ms; the command keeps running as background job ${value.jobId}`
            : renderResult(
              value as { kind: 'foreground' } & ShellRunResult & { stopped: boolean },
              escalationModes,
              (value as { governor?: import('./render.ts').GovernorBreachInfo }).governor,
            ),
      }],
      presentationMeta: (_args, value) => value.kind === 'foreground'
        ? (value.stopped ? { stopped: true } : null)
        : { jobId: value.jobId },
    },
    async execute(args: BashToolArgs, exec) {
      // Description is display metadata; workdir defaults to the caller's session.
      const standingPolicy = resolveSandboxPolicy(exec)
      const call = normalizeRedundantEscalation(args, standingPolicy?.mode)
      validateBashArgs(call, { escalation: escalationModes.length > 0, background: backgroundEnabled })
      const approvedMode = call.sandbox_permissions !== undefined && call.justification !== undefined
        ? await approveBashEscalation(call.sandbox_permissions, call.justification, exec, standingPolicy)
        : undefined
      const policy = approvedMode === undefined
        ? standingPolicy
        : { ...(standingPolicy as SandboxExecutionPolicy), mode: approvedMode }
      const workdir = resolveWorkdir(call.workdir, exec, standingPolicy?.workspaceRoot)
      const dshEnv = ctx.shellEnv.collect(exec)
      // Metering identity: every bash call is attributable to its session
      // (correlation always stamped when the agent is known); bounds apply
      // only when a governor is mounted and resolved a quota for the session.
      const correlation = exec.agent === undefined ? undefined : {
        sessionId: exec.agent.session.id,
        commandId: exec.callId,
        kind: 'shell' as const,
      }
      const limits = correlation === undefined ? undefined : governor?.limitsFor(correlation.sessionId)
      // The session's request-frozen promise: when its stack is this tool's
      // family, the promised executable is exactly what the model was told
      // runs, so the call stamps it and the executor never re-resolves.
      const sessionShell = ctx.get('sessionShell') as SessionShellFace | undefined
      const target = sessionShell !== undefined && exec.agent !== undefined
        ? sessionShell.dispatchTarget(exec.agent)
        : undefined
      const request = {
        command: call.command,
        // Stamped by the family's own tool: the visible tool and the executor
        // family stay aligned on routed (multi-family) hosts.
        family: 'bash' as const,
        ...target?.stack === 'bash' && target.executablePath !== undefined ? { shellPath: target.executablePath } : {},
        ...workdir !== undefined ? { workdir } : {},
        ...call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {},
        dshEnv,
        ...policy !== undefined ? { sandboxPolicy: policy } : {},
        ...correlation !== undefined ? { correlation } : {},
        ...limits !== undefined ? { limits } : {},
      }
      if (call.run_in_background === true) {
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          throw new ToolContextUnavailableError('background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs')
        }
        // The caller owns cancellation until ctx.jobs commits detached ownership.
        if (exec.signal.aborted) {
          const error = new HarnessError('tool call aborted', TOOL_ABORTED)
          error.name = 'AbortError'
          throw error
        }
        // Task preflight finishes before the starter can spawn a process.
        const id = jobs.start({
          kind: 'bash',
          label: call.command,
          ...exec.agent ? { owner: exec.agent } : {},
          run: () => processJob(
            signal => ctx.shell.start(ctx.shell.resolve({ ...request, signal })),
            process => processHooks(process, escalationModes),
          ),
        })
        return { kind: 'background' as const, jobId: id }
      }
      // An explicitly timed-out command can outlive its budget: with the jobs
      // service present and promotion enabled, the executor gets no fused
      // timeout and the tool races its own deadline instead — expiry adopts
      // the live process as a background job rather than killing it.
      const jobsService = ctx.get('jobs')
      if (call.timeoutMs !== undefined && config.promoteOnTimeout !== false && jobsService !== undefined) {
        return await runPromotableForeground({
          shell: ctx.shell,
          request,
          signal: exec.signal,
          jobs: jobsService,
          command: call.command,
          agent: exec.agent,
          toolCall: { callId: exec.callId },
          escalationModes,
          warn,
          abortedError: () => {
            const error = new HarnessError('tool call aborted', TOOL_ABORTED)
            error.name = 'AbortError'
            return error
          },
          breach: correlation === undefined ? undefined : governor?.breachFor(correlation.commandId),
        })
      }
      // The command is a job while it runs, so a viewer can follow or stop it;
      // a registry that refuses the record never fails the command.
      let record: ForegroundRecord | undefined
      const result = await ctx.shell.run(ctx.shell.resolve({
        ...request,
        signal: exec.signal,
        ...jobsService !== undefined ? {
          onProcess: (process: ShellProcess) => {
            const hooks = processHooks(process, escalationModes)
            const jobId = tolerate(warn, `registering the foreground job for ${JSON.stringify(call.command)}`, undefined, () => jobsService.start({
              kind: 'bash',
              label: call.command,
              ...exec.agent ? { owner: exec.agent } : {},
              foreground: true,
              toolCall: { callId: exec.callId },
              ...workdir !== undefined ? { cwd: workdir } : {},
              run: () => hooks,
            }))
            if (jobId !== undefined) record = { jobId, hooks }
          },
        } : {},
      }))
      if (result.aborted) {
        const error = new HarnessError('tool call aborted', TOOL_ABORTED)
        error.name = 'AbortError'
        throw error
      }
      // A human stop is reported in the result; the record itself never fails it.
      const registered = record
      const stopped = registered !== undefined && jobsService !== undefined
        && tolerate(warn, 'reading the foreground job record', false, () => isHumanStop(registered.hooks, jobsService.get(registered.jobId, exec.agent)))
      const breach = correlation === undefined ? undefined : governor?.breachFor(correlation.commandId)
      return {
        kind: 'foreground' as const,
        ...canonicalBashResult(result, stopped),
        ...breach !== undefined ? { governor: breach } : {},
      }
    },
    presentCall: presentBashCall,
    presentResult: presentBashResult,
  }))
}
