/**
 * Model-facing result rendering for the bash tool.
 *
 * @module @deepseek-ai/dsh-tool-bash/render
 */

import type { ShellProcessRead, ShellRunResult, ShellSandboxInfo, CollectedOutput } from '@deepseek-ai/dsh-shell'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { escalationHintMarker, sandboxDenialMarker } from '@deepseek-ai/dsh-sandbox'

/** Every spill file of one stream in byte order: its complete list, else its first path, else none. */
function spillFiles(paths: readonly string[] | undefined, first: string | undefined): readonly string[] {
  if (paths !== undefined && paths.length > 0) return paths
  return first === undefined ? [] : [first]
}

/** The `full output` clause of a loss or truncation notice: every spill path, or `(unavailable)`. */
function fullOutput(paths: readonly string[]): string {
  return paths.length > 0 ? paths.join(', ') : '(unavailable)'
}

/** Append the truncation notice (with every full-output spill path) to a stream's text. */
function streamText(output: CollectedOutput): string {
  if (!output.truncated) return output.text
  return `${output.text}\n[output truncated; full output: ${fullOutput(spillFiles(output.spillPaths, output.spillPath))}]`
}

/** Governor breach facts reported for one killed command. */
export interface GovernorBreachInfo {
  /** Breach kind, e.g. `memory-limit` or `session-quota`. */
  killed: string
  /** Peak resident memory observed for the command, when known. */
  peakBytes?: number
  /** The limit that was exceeded, when known. */
  limitBytes?: number
}

/** Render a byte count with a binary unit, e.g. `6.5GiB`. */
function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${unit === 0 ? value : value.toFixed(1)}${units[unit]}`
}

/**
 * Whether a read of this settled process appends the sandbox denial or runner-failure notice.
 * @param sandbox - the sandbox record attached to the result, if any.
 * @returns whether the record carries a denial or a runner failure.
 */
export function hasSandboxNotice(sandbox: ShellSandboxInfo | undefined): sandbox is ShellSandboxInfo {
  return sandbox?.runnerFailed === true || sandbox?.denied === true
}

/**
 * The sandbox notice one read of a settled confined process appends: a runner
 * failure outranks a denial, and a denial carries the escalation hint while
 * the composition advertises escalation.
 */
function sandboxNotice(sandbox: ShellSandboxInfo | undefined, escalationModes: readonly SandboxMode[]): string[] {
  if (!hasSandboxNotice(sandbox)) return []
  if (sandbox.runnerFailed) {
    return [`[sandbox: the sandbox runner itself failed under ${sandbox.mode} mode — the command did not run; this is a sandbox problem, not a command failure]`]
  }
  return [sandboxDenialMarker(sandbox.mode), ...escalationModes.length > 0 ? [escalationHintMarker('command')] : []]
}

/**
 * Shape one finished run into the text the model sees: stdout, then a marked
 * stderr section, then exit-status markers. Non-zero exits are reported, not
 * errored — the model decides how to react; only infrastructure failures
 * (spawn errors, aborts) surface as isError results.
 * @param result - the completed foreground run from the executor, with
 *   `stopped` true when a human stopped the command.
 * @param escalationModes - the escalation targets this composition advertises;
 *   non-empty adds the same-turn escalation hint after a denial marker
 *   (default `[]`: no hint).
 * @param breach - governor breach facts reported for one killed command,
 *   rendered before the exit markers.
 * @returns the model-facing text: output body (or `(no output)`), then any timeout/breach/stop/signal/exit markers, each on its own line.
 */
export function renderResult(
  result: ShellRunResult & { stopped?: boolean },
  escalationModes: readonly SandboxMode[] = [],
  breach?: GovernorBreachInfo,
): string {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)

  let body = out
  if (err.length > 0) {
    // Single newline between sections (stdout usually ends with one already).
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers: string[] = []
  // Keep the exit marker last because parseExitStatus anchors there.
  if (result.sandbox?.denied) {
    markers.push(sandboxDenialMarker(result.sandbox.mode))
    // Hint only when the composition exposes escalation, before the final exit marker.
    if (escalationModes.length > 0) {
      markers.push(escalationHintMarker('command'))
    }
  }
  // A command may trap SIGTERM and exit 0 after timeout; still report interruption.
  if (result.timedOut) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (breach !== undefined) {
    const peak = breach.peakBytes === undefined ? '' : ` (peak ${formatBytes(breach.peakBytes)}`
      + (breach.limitBytes === undefined ? '' : ` > limit ${formatBytes(breach.limitBytes)}`) + ')'
    markers.push(`[killed by ${breach.killed}${peak}]`)
  }
  // A human stop replaces the process exit status, which only records the kill.
  if (result.stopped === true) {
    markers.push('[stopped by the user]')
  } else if (result.signal !== null) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`)
  }
  if (markers.length === 0) return body

  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

/**
 * Shape one background-process read into the `job_output` delta the model
 * sees: the incremental delta, plus the lossy-read notice (with every
 * full-stream spill path of both streams) when in-memory truncation dropped
 * unread bytes, plus the settled sandbox notice. Empty-delta rendering is the
 * generic job controller's job.
 * @param read - one incremental read from the process handle.
 * @param sandbox - settled sandbox facts, when this was a confined process.
 * @param escalationModes - escalation targets advertised by this composition.
 * @returns the delta text with any loss or sandbox notice appended.
 */
export function renderProcessRead(
  read: ShellProcessRead,
  sandbox?: ShellSandboxInfo,
  escalationModes: readonly SandboxMode[] = [],
): string {
  const notices: string[] = []
  if (read.lossy) {
    const paths = [
      ...spillFiles(read.stdoutSpillPaths, read.stdoutSpillPath),
      ...spillFiles(read.stderrSpillPaths, read.stderrSpillPath),
    ]
    notices.push(`[some output was dropped from memory; full output: ${fullOutput(paths)}]`)
  }
  notices.push(...sandboxNotice(sandbox, escalationModes))
  if (notices.length === 0) return read.delta
  return `${read.delta}${read.delta.length > 0 && !read.delta.endsWith('\n') ? '\n' : ''}${notices.join('\n')}`
}

/**
 * The exit-status parse is the shared marker-contract half of the shell-tool
 * rendering story, owned by `@deepseek-ai/dsh-shell` so `dsh-tool-pwsh` reuses
 * it (its renderer emits the same markers). Re-exported here to keep
 * `../src/render.ts` a single import root for bash-tool consumers.
 */
export { parseExitStatus, type ParsedExitStatus } from '@deepseek-ai/dsh-shell'
