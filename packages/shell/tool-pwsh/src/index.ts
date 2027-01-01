/**
 * Model-facing PowerShell Consumer of the `ctx.shell` capability seam. Intended for
 * Windows compositions where a PowerShell executor (e.g.
 * `@deepseek-ai/dsh-pwsh-local`) backs `ctx.shell`; the tool contract is
 * PowerShell-dialect: native `C:\...` paths and `$env:NAME` variables.
 *
 * Behavior mirrors `dsh-tool-bash` call-for-call: foreground and
 * `run_in_background` execution (background handles register with the
 * generic `ctx.jobs` runtime), the managed `DSH_*` environment through the
 * shared `shell-env` registry, the per-call sandbox policy resolution (the
 * calling session's mode and cwd travel to the confining executor), the
 * sandbox-denial rendering with the same-turn escalation surface
 * (`sandbox_permissions` + `justification` resolved through
 * `ctx.approval`), and the bash marker/truncation rendering story. UI
 * presentation mirrors the bash tool's too: a completed foreground call is
 * a terminal card with the parsed exit-status pill, using the shared
 * exit-status parse from `@deepseek-ai/dsh-shell`.
 *
 * @module @deepseek-ai/dsh-tool-pwsh
 */

import { isAbsolute, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, TOOL_ABORTED, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, TerminalCallView, ToolExecution, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { ESCALATION_TARGETS, approveEscalation, normalizeRedundantEscalation, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { ShellBackendSelection, ShellExecutor, ShellRunResult, ShellTimeoutLimits } from '@deepseek-ai/dsh-shell'
import { parseExitStatus } from '@deepseek-ai/dsh-shell'
import { processHooks, processJob } from './background.ts'
import { runPromotableForeground } from './promotable.ts'
import { renderPwshResult } from './render.ts'
import type { RenderablePwshResult } from './render.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    pwsh: 'pwsh'
  }
}

/** Structural face of the session-shell service, when the composition carries it. */
interface SessionShellFace {
  dispatchTarget(agent: Agent): { entryId: string; stack: 'bash' | 'pwsh'; executablePath: string | undefined } | undefined
}

export const name = 'tool-pwsh'
export const inject = ['tools', 'shell', 'systemPrompt', 'shellEnv']

/** Configuration for the pwsh tool. */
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

/** Runtime configuration schema for the pwsh tool plugin. */
export const Config: z<Config> = z.object({
  enableRunInBackground: z.boolean().default(true),
  promoteOnTimeout: z.boolean().default(true),
})

/** Parsed tool args; execute validates value constraints absent from ParameterSchemaSpec. */
interface PwshToolArgs {
  command: string
  description: string
  timeoutMs?: number
  workdir?: string
  run_in_background?: boolean
  sandbox_permissions?: string
  justification?: string
}

/** The canonical foreground result of one pwsh call (the `output.schema` value shape). */
interface PwshForegroundResult {
  kind: 'foreground'
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
  timeoutMs: number
  stdout: { text: string; truncated: boolean; spillPath?: string; spillPaths?: string[] }
  stderr: { text: string; truncated: boolean; spillPath?: string; spillPaths?: string[] }
  sandbox?: { mode: string; denied: boolean; enforcement?: string; runnerFailed?: boolean }
}

/* jscpd:ignore-start -- minimal mirror of dsh-tool-bash's validation and execute plumbing (Agent Note). */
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

function validatePwshArgs(args: PwshToolArgs, advertised: AdvertisedArgs): void {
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
  // The escalation pairing (sandbox_permissions ⇔ justification, non-empty) is
  // the shared rule both enforcing families validate identically.
  validateEscalationArgs(args.sandbox_permissions, args.justification)
}
/* jscpd:ignore-end */

/* jscpd:ignore-start -- deliberate mirror of dsh-tool-bash's timeout description builders and SDK guide (pwsh Agent Note). */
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
function pwshGuide(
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

/* jscpd:ignore-end */

function pwshDescription(
  backgroundEnabled: boolean,
  escalationModes: readonly SandboxMode[],
  limits: ShellTimeoutLimits | undefined,
  promoteOnTimeout: boolean,
): string {
  const omitTimeout = limits !== undefined
    ? `\`timeoutMs\` only for commands expected to finish within the ${limits.defaultMs} ms default; never send empty-string placeholders. `
    : '`timeoutMs` only for commands expected to finish within the executor\'s configured default timeout; never send empty-string placeholders. '
  const base = 'Execute a PowerShell command (`pwsh -Command`) and return its stdout/stderr. '
    + 'Each call runs in a fresh pwsh process: no state (cwd, variables, functions) persists between calls — '
    + 'pass `workdir` instead of using `cd`. Use the smallest valid argument object: send required fields and only optional fields that change this call; '
    + 'omit `workdir` for the session workspace, '
    + (backgroundEnabled ? '`run_in_background` for foreground calls, and ' : '')
    + omitTimeout
    + 'Paths use native Windows form (`C:\\...`); read environment '
    + 'variables with `$env:NAME`. Non-zero exits are reported as `[exit code: N]`. '
    + 'Current harness environment facts are exposed through managed `$env:DSH_*` variables; inspect them when needed. '
    + 'Commands may run under a file sandbox; a blocked file operation is reported as `[sandbox: file access denied under <mode> mode]` — a policy denial, not a bug in the command; do not retry another way. '
    + 'Long output is truncated to its tail; the full output is saved to a file whose path is reported when available. '
    + 'Before any delete or move, verify that the resolved absolute target path is the intended one; never run it against a computed path you have not checked. '
    + 'Do not assign to automatic variables such as `$HOME`; variable names are case-insensitive, so `$home` is the same read-only variable. '
    + 'On Windows a force-killed command settles as `[exit code: 1]` without a signal marker — treat it as an interruption, not a command failure. '
    + timeoutGuidance(limits, promoteOnTimeout, backgroundEnabled)
  if (escalationModes.length === 0) return base
  // The language-mode and named-pipe contracts below are Windows-restricted-token
  // behavior, but the gate is 'any confining executor is mounted'
  // (escalationModes non-empty). The conflation is safe today because every
  // shipped composition pairing tool-pwsh with a confining executor is
  // win32-only; a future POSIX pwsh-sandbox composition must gate both
  // sentences on the platform instead (tracked in the pwsh-tool-and-executor
  // Agent Note).
  return base + ' Under the Windows sandbox, read-only pwsh runs in PowerShell ConstrainedLanguage mode, while '
    + 'workspace-write stays in FullLanguage unless host policy says otherwise. In read-only, prefer cmdlets and core types (`[string]`, `[datetime]`, `[regex]`, `[guid]`); '
    + '.NET static calls (`[System.IO.*]::`, `[math]::`), `Add-Type`, COM objects, and reflection fail '
    + 'with "only core types" errors. `-f` formatting, property access, and core cmdlets work. '
    + 'In both confined modes, programs cannot open named pipes, so a command that captures another '
    + 'program\'s output through piped stdio (Node.js `child_process.spawn`/`exec` with the default '
    + '`stdio: \'pipe\'`) fails with EPERM, while `stdio: \'inherit\'` and `stdio: \'ignore\'` spawns '
    + 'work and PowerShell\'s own pipelines are unaffected. That EPERM is the documented boundary: '
    + 'do not retry the command another way — escalate the exact command once or restructure it to '
    + 'avoid capturing output. '
    + 'Attempting a command the sandbox may deny is safe and expected: run it and read the '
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
 * Resolve an explicit workdir first, making a relative one session-workspace-relative;
 * otherwise use the session header cwd and leave executor defaulting as the fallback.
 */
function resolveWorkdir(modelWorkdir: string | undefined, exec: { agent?: Agent }): string | undefined {
  const headerCwd = exec.agent?.session.header.cwd
  if (modelWorkdir === undefined) return headerCwd
  if (headerCwd !== undefined && !isAbsolute(modelWorkdir)) {
    return resolvePath(headerCwd, modelWorkdir)
  }
  return modelWorkdir
}

/** Detach the executor DTO from readonly Service Definition types into plain JSON data. */
function canonicalPwshResult(result: ShellRunResult): PwshForegroundResult {
  const output = (stream: ShellRunResult['stdout']) => ({
    text: stream.text,
    truncated: stream.truncated,
    ...stream.spillPath !== undefined ? { spillPath: stream.spillPath } : {},
    ...stream.spillPaths !== undefined ? { spillPaths: [...stream.spillPaths] } : {},
  })
  return {
    kind: 'foreground',
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    /* jscpd:ignore-start -- the canonical projection and background-handle shape mirror dsh-tool-bash's by design (Agent Note). */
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

/** Canonical background-handle properties shared by the pwsh output union. */
const BACKGROUND_OUTPUT_PROPERTIES = {
  kind: { type: 'string', required: true, const: 'background' },
  jobId: { type: 'string', required: true },
} as const
/* jscpd:ignore-end */

/* jscpd:ignore-start -- deliberate mirror of dsh-tool-bash's apply() preamble (pwsh-tool-and-executor Agent Note). */
export function apply(ctx: Context, config: Config = {}): void {
  const backgroundEnabled = config.enableRunInBackground ?? true
  const promoteOnTimeout = config.promoteOnTimeout !== false
  const timeoutLimits = reportedLimits(ctx.shell, 'pwsh')
  const defaultMode = ctx.shell.sandboxMode
  const escalationModes: readonly SandboxMode[] = defaultMode === undefined ? [] : ESCALATION_TARGETS
  const sandboxPolicy: SandboxPolicyService | undefined = defaultMode === undefined ? undefined : ctx.get('sandboxPolicy')
  if (defaultMode !== undefined && sandboxPolicy === undefined) {
    throw new Error('tool-pwsh: the mounted bash executor confines but ctx.sandboxPolicy is missing')
  }
  /* jscpd:ignore-end */
  /**
   * Resolve the complete standing policy for this call when a confining executor is mounted: the session's,
   * or the enclosing execution's approved grant for a nested call.
   */
  const resolveSandboxPolicy = (exec: ToolExecution): SandboxExecutionPolicy | undefined =>
    sandboxPolicy?.resolve({
      ...exec.agent === undefined ? {} : { session: exec.agent.session },
      ...exec.parent === undefined ? {} : { parent: exec.parent },
    })

  /* jscpd:ignore-start -- deliberate mirror of dsh-tool-bash's escalation resolver (pwsh-tool-and-executor Agent Note). */
  /**
   * Resolve a sandbox-escalation request through `ctx.approval` BEFORE
   * anything executes, delegating the shared fail-closed sequence (strict
   * widening, channel resolution, outcome mapping) to
   * {@link approveEscalation}. This tool contributes only the approval
   * ingredients; {@link validatePwshArgs} has already rejected the fields when
   * no sandboxing executor advertises them. The shared policy resolver is
   * required whenever the executor advertises confinement, so a split
   * composition fails at tool-plugin load.
   */
  const approvePwshEscalation = (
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
        toolName: 'pwsh',
        signal: exec.signal,
      },
    )
  }
  /* jscpd:ignore-end */

  ctx.systemPrompt.section({
    name: 'tool:pwsh',
    order: 105,
    tools: ['pwsh'],
    text: 'Non-zero exits are reported as `[exit code: N]` markers; investigate failures before moving on. '
      + 'On Windows a killed process settles as `[exit code: 1]` without a signal marker; treat a bare exit 1 after an interruption as a termination, not a command failure. '
      + 'Omit optional arguments that do not change this call.'
      + (escalationModes.length > 0 ? ' On ordinary calls, omit both sandbox_permissions and justification; include them only for a denied command retried in a strictly wider mode with a non-empty reason.' : ''),
  })

  ctx.tools.register(defineTool({
    name: 'pwsh',
    sdk: {
      module: 'shell',
      overview: 'To run workspace commands, execute a shell and check its output and exit status.',
      parameters: {
        description: 'Summarize the command in 5–10 words.',
        timeoutMs: 'Foreground time limit in milliseconds, capped by the configured maximum.',
        run_in_background: 'Return a job ID immediately. No command timeout applies.',
      },
      guide: pwshGuide('pwsh', backgroundEnabled, timeoutLimits, promoteOnTimeout),
    },
    description: pwshDescription(backgroundEnabled, escalationModes, timeoutLimits, promoteOnTimeout),
    /* jscpd:ignore-start -- deliberate mirror of dsh-tool-bash's parameter surface (pwsh-tool-and-executor Agent Note). */
    parameters: {
      command: { type: 'string', required: true, description: 'The PowerShell command to execute.' },
      description: {
        type: 'string',
        required: true,
        description: 'Clear, concise description of what this command does in active voice, '
          + '5-10 words (shown in the UI). Examples: "ls" → "List files in current directory"; '
          + '"git status" → "Show working tree status"; "Get-Process" → "List running processes".',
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
    /* jscpd:ignore-end */
    output: {
      // The foreground result wire shape mirrors dsh-tool-bash's by contract —
      // consumers of one must accept the other (see the pwsh-tool-and-executor
      // Agent Note).
      /* jscpd:ignore-start -- deliberate result-schema symmetry with dsh-tool-bash. */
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
            },
          },
        ],
      },
      /* jscpd:ignore-end */
      render: (_args, value) => [{
        type: 'text',
        text: value.kind === 'background'
          ? `started background job ${value.jobId}`
          : value.kind === 'timeout-background'
            ? `timed out after ${value.timeoutMs}ms; the command keeps running as background job ${value.jobId}`
            : renderPwshResult(value as RenderablePwshResult, escalationModes),
      }],
    },
    /* jscpd:ignore-start -- the execute path mirrors dsh-tool-bash's by design (see the pwsh-tool-and-executor Agent Note). */
    async execute(args: PwshToolArgs, exec) {
      // Description is display metadata; workdir defaults to the caller's session.
      const standingPolicy = resolveSandboxPolicy(exec)
      const call = normalizeRedundantEscalation(args, standingPolicy?.mode)
      validatePwshArgs(call, { escalation: escalationModes.length > 0, background: backgroundEnabled })
      const approvedMode = call.sandbox_permissions !== undefined && call.justification !== undefined
        ? await approvePwshEscalation(call.sandbox_permissions, call.justification, exec, standingPolicy)
        : undefined
      const policy = approvedMode === undefined
        ? standingPolicy
        : { ...(standingPolicy as SandboxExecutionPolicy), mode: approvedMode }
      const workdir = resolveWorkdir(call.workdir, exec)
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
        family: 'pwsh' as const,
        ...target?.stack === 'pwsh' && target.executablePath !== undefined ? { shellPath: target.executablePath } : {},
        ...workdir !== undefined ? { workdir } : {},
        ...call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {},
        dshEnv: ctx.shellEnv.collect(exec),
        ...policy !== undefined ? { sandboxPolicy: policy } : {},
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
          kind: 'pwsh',
          label: call.command,
          ...exec.agent ? { owner: exec.agent } : {},
          run: () => processJob(
            signal => ctx.shell.start(ctx.shell.resolve({ ...request, signal })),
            process => processHooks(process, escalationModes),
          ),
        })
        return { kind: 'background' as const, jobId: id }
      }
      const jobsService = ctx.get('jobs')
      if (call.timeoutMs !== undefined && config.promoteOnTimeout !== false && jobsService !== undefined) {
        return await runPromotableForeground({
          shell: ctx.shell,
          request,
          signal: exec.signal,
          jobs: jobsService,
          command: call.command,
          agent: exec.agent,
          escalationModes,
          abortedError: () => {
            const error = new HarnessError('tool call aborted', TOOL_ABORTED)
            error.name = 'AbortError'
            return error
          },
        })
      }
      const result = await ctx.shell.run(ctx.shell.resolve({
        ...request,
        signal: exec.signal,
      }))
      if (result.aborted) {
        const error = new HarnessError('tool call aborted', TOOL_ABORTED)
        error.name = 'AbortError'
        throw error
      }
      return canonicalPwshResult(result)
    },
    /* jscpd:ignore-end */
    /* jscpd:ignore-start -- the background call card mirrors presentBashCall's by design (Agent Note). */
    presentCall: (args: PwshToolArgs): TerminalCallView | GenericCallView => {
      // Background acknowledgements carry no terminal exit status; the generic
      // card mirrors the bash tool's background presentation.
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
    },
    /* jscpd:ignore-end */
    /* jscpd:ignore-start -- the completed-result presentation mirrors presentBashResult's by design (Agent Note). */
    presentResult: (args: unknown, result: ToolResult): ToolResultView | undefined => {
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
    },
    /* jscpd:ignore-end */
  }))
}
