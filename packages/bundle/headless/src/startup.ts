/**
 * The one-shot app's command-line provider: it parses the task positional,
 * the per-run controls, `--help`, and the `sessions` and `models` subcommands,
 * then publishes {@link HEADLESS_STARTUP_SERVICE}. The runner is an ordinary
 * consumer whose lazy config waits for that service.
 * @module @deepseek-ai/dsh-headless/startup
 */

import { Command, Option } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { PLAN_TEMPLATES } from '@deepseek-ai/dsh-agent-tool-presentation/plans'
import { MISSING_TASK } from './input.ts'

/** Stable Cordis plugin name. */
export const name = 'headless-startup'

/** Services required before the task can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided by this plugin and injected by the one-shot runner. */
export const HEADLESS_STARTUP_SERVICE = 'headlessStartup'

/** What one invocation asks for: answer the task, or list sessions or models as one JSON document. */
export type HeadlessOperation = 'run' | 'sessions' | 'models'

/** Widest file policy one run may use. The runner refuses a value wider than the session's standing mode. */
export type HeadlessPermission = 'read-only' | 'workspace-write' | 'danger-full-access'

/** What the runner row reads from {@link HEADLESS_STARTUP_SERVICE}. */
export interface HeadlessStartupValues {
  /** Selected operation. */
  operation: HeadlessOperation
  /** The task text this invocation asked for; absent for a list operation. */
  task?: string
  /** Select newline-delimited events on stdout. */
  json?: boolean
  /** Report human-readable phases on stderr. */
  progress?: boolean
  /** Exact identity of a compatible stored conversation. */
  sessionId?: string
  /** `provider/model`, or a bare model id under the default selection's provider. */
  model?: string
  /** Requested file policy for this run; the policy gate refuses a wider one. */
  permission?: HeadlessPermission
  /** Whole milliseconds the task interval may take, counted from submission. */
  timeoutMs?: number
  /** Shipped tool plan a fresh session starts on; refused together with `--session-id`. */
  toolPlan?: string
}

/** The root command's options as commander reads them. */
interface RunOptions {
  json?: boolean
  progress?: boolean
  sessionId?: string
  model?: string
  permission?: HeadlessPermission
  timeout?: string
  toolPlan?: string
}

/** Milliseconds per accepted `--timeout` unit; a bare count is seconds. */
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const

/**
 * Read `--timeout` as a positive whole count of `ms`, `s`, `m` or `h`.
 * @param program - the command that reports the usage error.
 * @param value - the option's text.
 * @returns the whole milliseconds; the largest schedulable delay is the ceiling.
 */
function timeoutMsOf(program: Command, value: string): number {
  const match = /^(\d+)(ms|s|m|h)?$/u.exec(value)
  // The pattern admits only these units, so the capture indexes the table directly.
  const unit = (match?.[2] ?? 's') as keyof typeof UNIT_MS
  const timeoutMs = match === null ? Number.NaN : Number(match[1]) * UNIT_MS[unit]
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    program.error(`error: --timeout takes a positive whole number of ms, s, m or h, got "${value}"`)
  }
  return timeoutMs
}

/**
 * This app's command: the task positional, its per-run controls, the list
 * subcommands, and its help text.
 * @param ctx - plugin context that receives the selected invocation.
 * @returns a fresh program, so one process can parse more than once (tests).
 */
function headlessCommand(ctx: Context): Command {
  const program = new Command()
    .name('dsh --profile headless')
    .description('Answer one task, print the final assistant message, and exit.')
    .helpOption('-h, --help', 'show this help')
    .option('--json', 'write newline-delimited run events to stdout')
    .option('--progress', 'show progress on stderr, keeping the answer on stdout')
    .option('--session-id <id>', 'continue an existing compatible session in this directory')
    .option('--model <id>', 'answer with provider/model, or a model id under the default provider')
    .addOption(new Option('--permission <mode>', 'cap file effects for this run; a value wider than the session\'s mode is refused')
      .choices(['read-only', 'workspace-write', 'danger-full-access']))
    .option('--timeout <duration>', 'cancel the run after a positive whole count of ms, s, m or h (a bare count is seconds)')
    .addOption(new Option('--tool-plan <plan>', 'start the new session on a shipped tool plan')
      .choices(PLAN_TEMPLATES.map(template => template.id)))
    .argument('[task...]', 'task words, or - for stdin (also the default when piped)')
  // Commander hands a root option placed before the subcommand to the root, so
  // the subcommands reject run options here instead of silently ignoring them.
  const list = (operation: 'sessions' | 'models') => (): void => {
    if (Object.keys(program.opts()).length > 0) program.error(`error: ${operation} takes no options`)
    ctx.provide(HEADLESS_STARTUP_SERVICE, { operation } satisfies HeadlessStartupValues)
  }
  program.command('sessions').description('list the top-level sessions of this home as one JSON document').action(list('sessions'))
  program.command('models').description('list the models --model accepts for a fresh session as one JSON document').action(list('models'))
  program.action(() => {
    const options = program.opts<RunOptions>()
    if (options.json && options.progress) program.error('error: choose either --json or --progress')
    if (options.sessionId !== undefined && !/^session-[a-zA-Z0-9_-]{1,128}$/u.test(options.sessionId)) {
      program.error('error: invalid --session-id')
    }
    const { timeout, ...rest } = options
    const timeoutMs = timeout === undefined ? {} : { timeoutMs: timeoutMsOf(program, timeout) }
    if (program.args.includes('-') && program.args.length > 1) program.error('error: - must be the only task argument')
    const task = program.args.length === 0 ? '-' : program.args.join(' ')
    if (task.trim() === '') program.error(`error: ${MISSING_TASK}`)
    ctx.provide(HEADLESS_STARTUP_SERVICE, { operation: 'run', task, ...rest, ...timeoutMs } satisfies HeadlessStartupValues)
  })
    .addHelpText('after', `
Examples:
  dsh --profile headless "run the tests"     answer one task and exit
  dsh --profile headless --json - < task.md
  dsh --profile headless --session-id <id> "continue the review"
  dsh --profile headless --model <provider>/<model> --permission read-only --timeout 10m "audit the diff"
  dsh --profile headless --tool-plan investigation "trace the failing request"   start on a shipped tool plan
  dsh --profile headless sessions             list the sessions --session-id can resume
  dsh --profile headless models               list the models --model accepts
`)
  return program
}

/**
 * Parse and provide the one-shot invocation as an ordinary Cordis service.
 * The command's action publishes a task or stdin marker, or a list operation.
 * The runner owns pipe I/O and the JSON documents.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  parseCmdline(ctx, headlessCommand(ctx))
}
