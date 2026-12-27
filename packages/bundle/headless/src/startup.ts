/**
 * The one-shot app's command-line provider: it parses the task positional and
 * `--help`, then publishes {@link HEADLESS_STARTUP_SERVICE}. The runner is an
 * ordinary consumer whose lazy config waits for that service.
 * @module @deepseek-ai/dsh-headless/startup
 */

import { Command } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'

/** Stable Cordis plugin name. */
export const name = 'headless-startup'

/** Services required before the task can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided by this plugin and injected by the one-shot runner. */
export const HEADLESS_STARTUP_SERVICE = 'headlessStartup'

/** What the runner row reads from {@link HEADLESS_STARTUP_SERVICE}. */
export interface HeadlessStartupValues {
  /** The task text this invocation asked for. */
  task: string
  /** Select newline-delimited events on stdout. */
  json?: boolean
  /** Report human-readable phases on stderr. */
  progress?: boolean
  /** Exact identity of a compatible stored conversation. */
  sessionId?: string
}

/**
 * This app's command: the task positional, its description, and its help text.
 * @returns a fresh program, so one process can parse more than once (tests).
 */
function headlessCommand(): Command {
  return new Command()
    .name('dsh --profile headless')
    .description('Answer one task, print the final assistant message, and exit.')
    .helpOption('-h, --help', 'show this help')
    .option('--json', 'write newline-delimited run events to stdout')
    .option('--progress', 'show progress on stderr, keeping the answer on stdout')
    .option('--session-id <id>', 'continue an existing compatible session in this directory')
    .argument('[task...]', 'task words, or - for stdin (also the default when piped)')
    .addHelpText('after', `
Examples:
  dsh --profile headless "run the tests"     answer one task and exit
  dsh --profile headless --json - < task.md
  dsh --profile headless --session-id <id> "continue the review"
`)
}

/**
 * Parse and provide the one-shot task as an ordinary Cordis service. The
 * command's action publishes a task or stdin marker. The runner owns pipe I/O.
 * @param ctx - plugin context carrying the command line.
 */
export function apply(ctx: Context): void {
  const program = headlessCommand()
  program.action(() => {
    const options = program.opts<Omit<HeadlessStartupValues, 'task'>>()
    if (options.json && options.progress) program.error('error: choose either --json or --progress')
    if (options.sessionId !== undefined && !/^session-[a-zA-Z0-9_-]{1,128}$/u.test(options.sessionId)) {
      program.error('error: invalid --session-id')
    }
    if (program.args.includes('-') && program.args.length > 1) program.error('error: - must be the only task argument')
    const task = program.args.length === 0 ? '-' : program.args.join(' ')
    if (task.trim() === '') program.error('error: a task is required, for example: dsh --profile headless "run the tests"')
    ctx.provide(HEADLESS_STARTUP_SERVICE, { task, ...options } satisfies HeadlessStartupValues)
  })
  parseCmdline(ctx, program)
}
