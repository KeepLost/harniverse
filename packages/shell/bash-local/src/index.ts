/**
 * Local Service Provider for the shell capability seam over the subprocess
 * capability seam. Public commands run as the platform default POSIX shell (`zsh -c`
 * on macOS, `bash -c` elsewhere) in a managed process group spawned
 * through `ctx.subprocess`; subclasses may reuse the same mechanics with an
 * explicit argv. This executor owns command defaulting, deadlines and cause
 * classification, the model-friendly terminal environment, and the
 * process handle every caller reads: the model-facing stdout/stderr merge of
 * the consuming `readOutput()` cursor, the independent `tapOutput()` cursor,
 * paged access to the complete streams, and `kill()`. Execution policy
 * belongs in `tools/pre-execute` or a sandboxing executor.
 * @module @deepseek-ai/dsh-bash-local
 */

import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { commandShellArgv, SHELL_SETTINGS_NAMESPACE, ShellExecutor } from '@deepseek-ai/dsh-shell'
import type {
  CollectedOutput,
  ShellExecRequest,
  ShellExecSpec,
  ShellOutputStream,
  ShellOutputStreams,
  ShellProcess,
  ShellProcessRead,
  ShellRunResult,
  ShellTimeoutLimits,
} from '@deepseek-ai/dsh-shell'
import { dshEnvTombstones } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessCollect, SubprocessHandle, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { installSettingsSection } from '@deepseek-ai/dsh-settings'
import { clampTimeout, deadline, MAX_TIMER_DELAY_MS, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { hostPriorsSync, hostFilePrior } from '@deepseek-ai/dsh-fs-codec'
import type { HostPriors } from '@deepseek-ai/dsh-fs-codec'
import type { SubprocessOutputDecoding } from '@deepseek-ai/dsh-subprocess'

/**
 * Model-friendly environment overrides: disable colors, pagers, and
 * interactive terminal features that would garble tool output (the same set
 * Codex hardcodes; Claude Code achieves it via TERM=dumb). Bash-tool policy —
 * merged first into the spawn's explicit env, so a trusted caller's own entry
 * still wins; the ambient base underneath is the harness's complete environment.
 */
export const ENV_OVERRIDES = {
  NO_COLOR: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
} as const

/** Default SIGTERM→SIGKILL grace period (the `graceMs` config; matches OpenCode's 3s). */
const DEFAULT_GRACE_MS = 3_000

/** Default per-stream spill cap (the `maxSpillBytes` config). */
const DEFAULT_MAX_SPILL_BYTES = 64 * 1024 * 1024

/**
 * The output-decoding spec for one bash command, derived from the child's
 * FINAL locale environment (`LC_ALL > LC_CTYPE > LANG` after every env layer
 * merged): a legacy charset decodes invalid lines through itself; a UTF-8, C,
 * or unset locale keeps plain UTF-8 — byte-identical to the historical
 * collector on UTF-8 hosts. `LANG` is deliberately never rewritten.
 * @param env - the merged environment the child will run with.
 * @returns plain UTF-8, or mixed decoding over the locale's legacy charset.
 */
export function bashOutputDecoding(env: NodeJS.ProcessEnv): SubprocessOutputDecoding {
  const priors: HostPriors = hostPriorsSync({ platform: 'linux', env })
  const legacy = hostFilePrior(priors)
  return legacy === undefined ? { kind: 'utf-8' } : { kind: 'mixed', legacy: [legacy] }
}

/** Plugin config (all optional — `static Config` supplies the defaults). */
export interface Config {
  /** Default working directory for commands (default: process.cwd()). */
  cwd?: string
  /** Default foreground timeout in milliseconds. */
  timeoutMs?: number
  /** Upper bound for per-call timeout overrides. */
  maxTimeoutMs?: number
  /** Per-stream in-memory output cap; overflow spills to temp files. */
  maxOutputBytes?: number
  /**
   * Per-FILE spill cap. A stream that reaches it rolls to a further spill
   * file, so nothing is discarded and every file stays bounded by this cap.
   */
  maxSpillBytes?: number
  /** Grace period for kill escalation and inherited pipes; at most `MAX_TIMER_DELAY_MS`. */
  graceMs?: number
  /**
   * Explicit POSIX shell executable overriding the platform default (a custom
   * registry default's path threads here through `$DSH_SHELL_DEFAULT_PATH`).
   * A per-spec materialized {@link ShellExecSpec.shellPath} still wins.
   */
  commandShellPath?: string
}

/** The shape after schemastery applied the defaults (cwd/commandShellPath have none). */
type ResolvedConfig = Required<Omit<Config, 'cwd' | 'commandShellPath'>> & Pick<Config, 'cwd' | 'commandShellPath'>

/** Project a settled collect-mode reader into the final CollectedOutput shape. */
function finalOutput(reader: SubprocessOutputReader): CollectedOutput {
  const read = reader.readFrom(0)
  return {
    text: read.text,
    truncated: read.lossy,
    ...read.spillPath !== undefined ? { spillPath: read.spillPath } : {},
    ...read.spillPaths !== undefined ? { spillPaths: read.spillPaths } : {},
  }
}

/**
 * The paging face of one collect-mode reader, which a provider exposes only
 * when it keeps whole-stream access; a reader without it yields no stream.
 * @param reader - a reader this executor requested from the subprocess provider.
 * @returns the reader itself as a paged stream, or `undefined` when it cannot page.
 */
function pagingStream(reader: SubprocessOutputReader): ShellOutputStream | undefined {
  return reader.readPage !== undefined && reader.totalBytes !== undefined
    ? reader as SubprocessOutputReader & ShellOutputStream
    : undefined
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`bash-local: ${name} must be a positive finite number`)
  }
}

/**
 * Reject a resolved section this executor could not run with. The schema
 * expresses neither "positive and finite" nor the timer bound `graceMs` has to
 * fit, so a stored value is refused where it is written instead of failing at
 * the next command.
 * @param config - the resolved section, schema-valid by construction.
 * @throws Error naming the field that cannot be used.
 */
export function assertServiceableBashConfig(config: Config): void {
  const resolved = config as ResolvedConfig
  assertPositiveFinite('timeoutMs', resolved.timeoutMs)
  assertPositiveFinite('maxTimeoutMs', resolved.maxTimeoutMs)
  assertPositiveFinite('maxOutputBytes', resolved.maxOutputBytes)
  assertPositiveFinite('maxSpillBytes', resolved.maxSpillBytes)
  assertPositiveFinite('graceMs', resolved.graceMs)
  if (resolved.graceMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`bash-local: graceMs must be no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}

/**
 * Local bash executor over `ctx.subprocess`. Bounded output, spill files, and
 * process-group SIGTERM→SIGKILL escalation are the subprocess service's
 * mechanics; this executor supplies their configured budgets per spawn, so a
 * still-running background process stays managed (killed and joined at
 * composition teardown) even across an executor reload.
 */
export class LocalBashExecutor extends ShellExecutor {
  static inject = ['subprocess']

  static Config: z<Config> = z.object({
    cwd: z.string(),
    timeoutMs: z.number().default(60_000),
    maxTimeoutMs: z.number().default(600_000),
    maxOutputBytes: z.number().default(64_000),
    maxSpillBytes: z.number().default(DEFAULT_MAX_SPILL_BYTES),
    graceMs: z.number().default(DEFAULT_GRACE_MS),
    commandShellPath: z.string(),
  })

  /** The currently authoritative config: the settings section, or the composition entry. */
  private source: () => ResolvedConfig

  /** Validated config (schemastery applied the defaults before construction). */
  get config(): ResolvedConfig {
    return this.source()
  }

  /**
   * Live foreground timeout limits from the active config or settings section.
   * @returns the live default and maximum timeout in milliseconds.
   */
  override timeoutLimits(): ShellTimeoutLimits {
    return { defaultMs: this.config.timeoutMs, maxMs: this.config.maxTimeoutMs }
  }

  constructor(ctx: Context, config: Config) {
    super(ctx)
    // Schemastery fills these fields before construction; the type does not encode that step.
    const entry = config as ResolvedConfig
    assertServiceableBashConfig(entry)
    this.source = () => entry
    installSettingsSection(ctx, SHELL_SETTINGS_NAMESPACE, LocalBashExecutor.Config, entry, {
      validate: assertServiceableBashConfig,
      setSource: (current) => {
        this.source = current as () => ResolvedConfig
      },
      // Every field is read through the getter at each command, so nothing
      // derived from the source needs rebuilding when the document changes.
      onChange: () => {},
    })
  }

  /**
   * Resolve a request into a fully-specified spec: fill `workdir` from
   * `config.cwd` (else `process.cwd()`) and `timeoutMs` from
   * `config.timeoutMs`, capped at `config.maxTimeoutMs`. In a remote execution
   * world no host directory exists, so a request without its own workdir
   * fails instead of falling back to one. The tool layer calls this before
   * {@link run}/{@link start}, so those methods receive explicit values and
   * never re-default.
   */
  resolve(request: ShellExecRequest): ShellExecSpec {
    const timeoutMs = clampTimeout(
      request.timeoutMs,
      this.config.timeoutMs,
      this.config.maxTimeoutMs,
      'bash-local: request.timeoutMs',
    )
    const stdoutMaxBytes = request.stdoutMaxBytes ?? this.config.maxOutputBytes
    assertPositiveFinite('request.stdoutMaxBytes', stdoutMaxBytes)
    return {
      command: request.command,
      workdir: this.resolveWorkdir(request),
      timeoutMs,
      stdoutMaxBytes,
      ...request.signal ? { signal: request.signal } : {},
      // Carry stdin/ordinary env/trusted dshEnv through verbatim — optional,
      // no config default. The subprocess service owns the base and merge order.
      ...request.stdin !== undefined ? { stdin: request.stdin } : {},
      ...request.env !== undefined ? { env: request.env } : {},
      ...request.dshEnv !== undefined ? { dshEnv: request.dshEnv } : {},
      // Carry a sandbox policy through verbatim: this executor never
      // confines, so the field is inert here (the seam contract) — a
      // sandboxing subclass overrides resolve() to stamp its default instead.
      sandboxPolicy: request.sandboxPolicy,
      // Metering identity and bounds ride verbatim; absent means unmetered.
      ...request.correlation !== undefined ? { correlation: request.correlation } : {},
      ...request.limits !== undefined ? { limits: request.limits } : {},
      // Materialized family executable; absent means this executor's
      // configured (or platform-default) shell.
      ...request.shellPath !== undefined ? { shellPath: request.shellPath } : {},
      // Live-process observer, called by run() right after the spawn; absent means none.
      ...request.onProcess !== undefined ? { onProcess: request.onProcess } : {},
    }
  }

  /**
   * Pick the request's workdir, refusing host-path fallbacks once the
   * subprocess provider's execution world is remote.
   * @param request - the shell request being resolved.
   * @returns an explicit workdir, or the host default in a local world.
   */
  private resolveWorkdir(request: ShellExecRequest): string {
    if (request.workdir !== undefined) return request.workdir
    if (this.ctx.subprocess.locality === 'remote') {
      throw new Error(
        'bash-local: the session must provide a workdir in a remote execution world (host directories do not exist there)',
      )
    }
    return this.config.cwd ?? process.cwd()
  }

  /** Map one resolved bash spec and explicit argv onto a fully-specified subprocess spawn. */
  // XXX(stateful-shell): evaluate persistent cwd or PTY sessions when workflows require shell state.
  private spawnSpec(
    spec: ShellExecSpec,
    argv: readonly string[],
    stdoutMaxBytes: number,
    signal: AbortSignal | undefined,
  ): SubprocessSpawnSpec {
    const collect = (maxBytes: number, env: NodeJS.ProcessEnv): SubprocessCollect => ({
      maxBytes,
      spill: { maxBytes: this.config.maxSpillBytes },
      decoding: bashOutputDecoding(env),
    })
    // The child's final locale decides the output decoding, so the merged env
    // is computed once and shared by the collect spec and the spawn.
    const env = { ...dshEnvTombstones(), ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv }
    return {
      argv,
      cwd: spec.workdir,
      env,
      stdio: {
        stdin: spec.stdin !== undefined ? { data: spec.stdin } : 'ignore',
        stdout: collect(stdoutMaxBytes, env),
        stderr: collect(this.config.maxOutputBytes, env),
      },
      graceMs: this.config.graceMs,
      signal,
      // Every command inherits the harness's complete environment, confined
      // or not: the user's credential/proxy/toolchain variables must reach the
      // child the same way they reach the user's interactive shell. A command
      // that runs without them is not the command the model issued; the
      // sandbox confines what the child can reach, never what it can read.
      // Only the managed `DSH_*` namespace is emptied first (see `env`).
      ambientEnv: 'full',
      ...spec.correlation !== undefined ? { correlation: spec.correlation } : {},
      ...spec.limits !== undefined ? { limits: spec.limits } : {},
    }
  }

  /** The collect-mode readers the executor itself requested (present by construction). */
  private static collected(handle: SubprocessHandle): { stdout: SubprocessOutputReader; stderr: SubprocessOutputReader } {
    const { stdout, stderr } = handle.collected
    /* v8 ignore start -- collect dispositions expose both readers by the seam contract; defensive. */
    if (stdout === undefined || stderr === undefined) {
      throw new Error('bash-local: subprocess implementation dropped a requested collect stream')
    }
    /* v8 ignore stop */
    return { stdout, stderr }
  }

  async run(spec: ShellExecSpec): Promise<ShellRunResult> {
    return this.runArgv(spec, this.commandArgv(spec))
  }

  /**
   * The `-c` argv for one spec's command: the spec's materialized executable
   * when the calling tool stamped one, else the configured override, else the
   * platform default. Never re-resolved through `PATH`.
   */
  private commandArgv(spec: ShellExecSpec): readonly [string, '-c', string] {
    return commandShellArgv(spec.command, process.platform, spec.shellPath ?? this.config.commandShellPath)
  }

  /**
   * Run an explicit argv with the foreground lifecycle, environment, output,
   * timeout, and cancellation semantics of this executor. Subclasses use this
   * after replacing the public command's shell argv at an execution boundary.
   * {@link ShellExecSpec.onProcess} receives the live handle right after the
   * spawn, before the run awaits the process.
   * @param spec - resolved execution settings and caller-owned command metadata.
   * @param argv - exact executable and arguments to hand to `ctx.subprocess`.
   * @returns the settled foreground result with collected output and cause facts.
   */
  protected async runArgv(spec: ShellExecSpec, argv: readonly string[]): Promise<ShellRunResult> {
    // One deadline combines timeout and upstream cancellation; disposal clears its timer.
    using d = deadline(spec.signal, spec.timeoutMs, 'BASH_TIMEOUT')
    const handle = this.ctx.subprocess.spawn(this.spawnSpec(spec, argv, spec.stdoutMaxBytes, d.signal))
    if (spec.onProcess !== undefined) {
      try {
        spec.onProcess(this.processHandle(handle, d.signal))
      } catch (error) {
        // The command already runs: a failing observer must neither fail the run nor leave the command unowned.
        this.ctx.logger.warn(`bash-local: the onProcess observer failed; the command keeps running: ${String(error)}`)
      }
    }
    const outcome = await handle.done
    const collected = LocalBashExecutor.collected(handle)
    // Only this executor's timeout reason counts as timedOut; outer deadlines count as aborts.
    const timedOut = timeoutOf(d.signal, 'BASH_TIMEOUT') !== undefined
    const aborted = d.signal.aborted && !timedOut
    return {
      ...outcome,
      timedOut,
      aborted,
      timeoutMs: spec.timeoutMs,
      stdout: finalOutput(collected.stdout),
      stderr: finalOutput(collected.stderr),
    }
  }

  start(spec: ShellExecSpec): ShellProcess | Promise<ShellProcess> {
    return this.startArgv(spec, this.commandArgv(spec))
  }

  /**
   * Start an explicit argv with the background lifecycle, environment, output,
   * cancellation, and process-tree ownership semantics of this executor.
   * Subclasses use this after replacing the public command's shell argv at an
   * execution boundary.
   * @param spec - resolved execution settings and caller-owned command metadata.
   * @param argv - exact executable and arguments to hand to `ctx.subprocess`.
   * @returns the live background handle; spawn rejection settles it as killed.
   */
  protected startArgv(spec: ShellExecSpec, argv: readonly string[]): ShellProcess {
    // Background runs ignore timeoutMs; callers stop them through kill() or spec.signal.
    const running = this.ctx.subprocess.spawn(this.spawnSpec(spec, argv, this.config.maxOutputBytes, spec.signal))
    return this.processHandle(running, spec.signal)
  }

  /**
   * The `ShellProcess` handle over one live subprocess: status facts that
   * settle with the process, the consuming model cursor (`readOutput`), the
   * independent non-consuming cursor (`tapOutput`) with the same
   * stdout/`[stderr]` merge, the paged complete streams, and the kill verb. A
   * spawn failure settles the handle as killed, and each cursor delivers the
   * note exactly once.
   * @param running - the handle the subprocess provider returned.
   * @param signal - the signal whose abort counts as a kill: a background spec's own signal, or a foreground run's fused deadline.
   * @returns the live handle, running until the process closes.
   */
  private processHandle(running: SubprocessHandle, signal: AbortSignal | undefined): ShellProcess {
    const collected = LocalBashExecutor.collected(running)

    // A spawn failure produces no process output, so the subprocess service has nothing
    // to buffer; the note is delivered exactly once through each cursor.
    let spawnFailureNote: string | undefined

    /** One consuming cursor with its own offsets: the stdout/[stderr] merge and one delivery of the spawn-failure note. */
    const cursor = (): (() => ShellProcessRead) => {
      let stdoutOffset = 0
      let stderrOffset = 0
      let spawnFailureDelivered = false
      return () => {
        const out = collected.stdout.readFrom(stdoutOffset)
        const err = collected.stderr.readFrom(stderrOffset)
        stdoutOffset = out.nextOffset
        stderrOffset = err.nextOffset

        // A failed spawn never produced process output, so the note and real
        // stderr text are mutually exclusive.
        let errText = err.text
        if (errText.length === 0 && spawnFailureNote !== undefined && !spawnFailureDelivered) {
          spawnFailureDelivered = true
          errText = spawnFailureNote
        }
        // Single newline between sections: stdout chunks usually end with one
        // already; add it only when missing.
        const separator = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : ''
        const delta = out.text
          + (errText.length > 0 ? `${separator}[stderr]\n${errText}` : '')
        return {
          delta,
          lossy: out.lossy || err.lossy,
          ...out.spillPath !== undefined ? { stdoutSpillPath: out.spillPath } : {},
          ...out.spillPaths !== undefined ? { stdoutSpillPaths: out.spillPaths } : {},
          ...err.spillPath !== undefined ? { stderrSpillPath: err.spillPath } : {},
          ...err.spillPaths !== undefined ? { stderrSpillPaths: err.spillPaths } : {},
        }
      }
    }

    const proc: ShellProcess = {
      status: 'running',
      exitCode: null,
      signal: null,
      done: running.done.then((outcome) => {
        // Any signal termination is killed, including a command signaling itself.
        if (proc.status === 'running') {
          proc.status = signal?.aborted === true || outcome.signal !== null ? 'killed' : 'completed'
        }
        proc.exitCode = outcome.exitCode
        proc.signal = outcome.signal
        this.onProcessDone(proc, collected.stderr.readFrom(0).text, false)
      }, (error: unknown) => {
        // Spawn failures settle the handle as killed and surface through the read path.
        proc.status = 'killed'
        spawnFailureNote = `spawn failed: ${String(error)}`
        this.onProcessDone(proc, spawnFailureNote, true, error)
      }),
      readOutput: cursor(),
      tapOutput: cursor(),
      outputStreams: (): ShellOutputStreams | undefined => {
        const stdout = pagingStream(collected.stdout)
        const stderr = pagingStream(collected.stderr)
        if (stdout === undefined && stderr === undefined) return undefined
        return { ...stdout !== undefined ? { stdout } : {}, ...stderr !== undefined ? { stderr } : {} }
      },
      kill: (): boolean => {
        if (proc.status !== 'running') return false
        proc.status = 'killed'
        running.terminate()
        return true
      },
    }
    return proc
  }

  /**
   * Settlement hook for subclasses that attach execution facts to a process.
   * Called after exit facts or spawn-failure output are stamped and before
   * {@link ShellProcess.done} resolves. The base implementation is intentionally
   * empty.
   * @param _proc - the settled process handle.
   * @param _stderr - the process's retained stderr tail used by subclasses for settlement classification.
   * @param _spawnFailed - whether the subprocess promise rejected before a process started.
   * @param _spawnError - the original spawn rejection reason, which may itself be undefined.
   */
  protected onProcessDone(_proc: ShellProcess, _stderr: string, _spawnFailed: boolean, _spawnError?: unknown): void {}
}

export default LocalBashExecutor
