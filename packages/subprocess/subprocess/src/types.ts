/**
 * Vocabulary for the subprocess Service Definition: fully-specified spawn requests with
 * Node-shaped per-stream stdio modes, bounded collected output with spill
 * recovery, raw piped streams, and tree-scoped termination. Command
 * defaulting, shell semantics, protocol framing, and presentation belong to
 * consumers such as the bash executor seam.
 * @module dsh-subprocess/types
 */

import type { Duplex, Readable, Writable } from 'node:stream'

/** Namespace prefix reserved for DeepSeek Harness-managed child environment facts. */
export const DSH_ENV_PREFIX = 'DSH_' as const

/** One environment key inside the managed {@link DSH_ENV_PREFIX} namespace. */
export type DshEnvironmentKey = `${typeof DSH_ENV_PREFIX}${string}`

/** Trusted DeepSeek Harness variables for one child-process execution. */
export type DshEnvironment = Readonly<Record<DshEnvironmentKey, string>>

/** One captured stream: the (possibly truncated) text plus recovery info. */
export interface CollectedOutput {
  /** Collected text — the TAIL of the stream when truncated. */
  text: string
  /** True when bytes were dropped from `text`. */
  truncated: boolean
  /** Path of the first spill file, when truncated; absent unless the spill files together hold the complete stream. */
  spillPath?: string
  /**
   * Every spill file in byte order — together the complete stream — when
   * truncation produced at least one; absent under the same condition as `spillPath`.
   */
  spillPaths?: readonly string[]
}

/**
 * stdin disposition. `'ignore'` leaves fd 0 on `/dev/null`; `'pipe'` exposes
 * {@link SubprocessHandle.stdin} for the caller's ongoing protocol writes;
 * `{ data }` writes the bytes and closes (the batch shape).
 */
export type SubprocessStdinMode = 'ignore' | 'pipe' | { readonly data: string }

/**
 * Text decoding applied to collected output. `'utf-8'` (the default and the
 * historical behavior) decodes everything as UTF-8; `'mixed'` judges line by
 * line — valid UTF-8 lines stay UTF-8, and only an invalid line decodes
 * through the stream's legacy code pages (Windows OEM/ANSI or a POSIX locale
 * charset). Collectors decode whole retained windows and hold back incomplete
 * trailing sequences, so a read's `nextOffset` may sit before the newest
 * retained byte.
 */
export type SubprocessOutputDecoding =
  | { readonly kind: 'utf-8' }
  | { readonly kind: 'mixed'; readonly legacy: readonly string[] }

/**
 * Bounded in-memory collection for one output stream, with an optional
 * full-stream spill file. Omitting `spill` keeps only the in-memory tail —
 * the diagnostic-tail shape (a language server's stderr); including it makes
 * the complete stream recoverable up to its cap (the bash tool shape).
 */
export interface SubprocessCollect {
  /** In-memory cap in bytes; overflow keeps the TAIL. */
  maxBytes: number
  /** Full-stream spill files; absent disables spilling entirely. */
  spill?: {
    /**
     * Byte cap for ONE spill file. A longer stream rolls to a further file
     * instead of discarding what it already wrote: every byte that left the
     * in-memory tail stays recoverable from the spill files.
     */
    maxBytes: number
  }
  /** Output decoding; omitted means UTF-8. */
  decoding?: SubprocessOutputDecoding
}

/**
 * stdout/stderr disposition. `'pipe'` exposes the raw `Readable` for the
 * caller's protocol decoding; `'inherit'` passes the parent's descriptor
 * through (child diagnostics land on the harness's own stream); a
 * {@link SubprocessCollect} object buffers boundedly with offset-based reads.
 */
export type SubprocessOutputMode = 'pipe' | 'inherit' | SubprocessCollect

/** Per-stream stdio dispositions, all explicit — this seam applies no defaults. */
export interface SubprocessStdio {
  stdin: SubprocessStdinMode
  stdout: SubprocessOutputMode
  stderr: SubprocessOutputMode
  /** Request a separate byte-mode duplex channel; omission creates none. */
  control?: 'pipe'
}

/**
 * Runtime identity of one metered execution: which session asked for it and
 * which command invocation it answers to. Consumers that stamp a correlation
 * opt the spawn into resource metering; unstamped spawns stay unmetered.
 */
export interface SubprocessCorrelation {
  /** Owning session id (the agent whose command is running). */
  readonly sessionId: string
  /** Caller-stable command invocation id (e.g. the tool call id). */
  readonly commandId: string
  /** Execution surface that stamped the correlation. */
  readonly kind: 'shell' | 'terminal' | 'other'
}

/**
 * Kernel-enforced resource bounds requested for one spawn. Providers apply
 * them best-effort with substrate-appropriate mechanisms; the absence of a
 * bound means unbounded, not a hidden default.
 */
export interface SubprocessLimits {
  /** Address-space (approximate resident-memory) ceiling in bytes. */
  readonly maxMemoryBytes?: number
}

/**
 * A fully-specified spawn request. This seam applies no defaults: every
 * disposition, limit, and directory is explicit, so the caller's own config —
 * not a hidden subprocess-service default — decides them (the `dsh-shell`
 * request/spec split is the owning template).
 */
export interface SubprocessSpawnSpec {
  /** Executable and arguments; `argv[0]` is the program. Never shell-interpreted here. */
  argv: readonly string[]
  /** Working directory for the child. */
  cwd: string
  /** Per-stream stdio dispositions. */
  stdio: SubprocessStdio
  /**
   * Positive finite grace period in milliseconds, no greater than
   * `MAX_TIMER_DELAY_MS`, for the {@link SubprocessHandle.terminate} escalation
   * and for draining still-open collected pipes after the process exits (an
   * inherited descriptor held by a surviving descendant cannot hold the
   * outcome open indefinitely).
   */
  graceMs: number
  /**
   * Abort signal — starts the terminate escalation on the process tree when
   * it fires. The caller owns deadlines and cause classification; this seam
   * only reacts to the abort.
   */
  signal?: AbortSignal | undefined
  /**
   * Explicit environment entries merged onto the implementation's ambient
   * parent base (see `scrubbedParentEnv`), with no namespace validation. A
   * string is a deliberate caller opt-in that wins over the ambient value, so
   * a current `DSH_*` fact or a replaced credential arrives as supplied;
   * `undefined` is a tombstone that removes an ambient entry from the child.
   */
  env?: NodeJS.ProcessEnv | undefined
  /**
   * Which ambient environment the child inherits. `'scrubbed'` (the default)
   * starts from the parent environment without its `DSH_*` and proxy names;
   * the user's credentials arrive as the shell has them. `'full'` starts from
   * the harness's own `process.env` verbatim — for a child that must run
   * exactly as the user's own tools would, proxies included: the model-facing
   * shells (the bash/pwsh executors in every sandbox mode and the
   * model-facing PTY) and a user terminal. Such a spawner merges
   * `dshEnvTombstones()` first, so the managed namespace stays free of
   * inherited values. Explicit {@link env} entries merge on top in either mode.
   */
  ambientEnv?: 'full' | 'scrubbed' | undefined
  /**
   * Metering identity: stamps the spawn as belonging to one session command.
   * Present spawns are reported through `subprocess/spawned` / `subprocess/exited`
   * and become eligible for resource metering; absent spawns stay private to
   * their spawner. A spawn that fails before acquiring a pid reports only the
   * paired `subprocess/exited` with null exit facts.
   */
  correlation?: SubprocessCorrelation | undefined
  /** Resource bounds the provider should enforce for this spawn. */
  limits?: SubprocessLimits | undefined
}

/**
 * Exit facts of one closed process — Node's `close`-event vocabulary.
 * Deliberately carries NO timeout or cancellation classification (the caller
 * reads the signal it owns to classify causes) and NO output: collected
 * streams stay readable through {@link SubprocessHandle.collected} after
 * settlement, so batch and streaming callers share one access path.
 */
export interface SubprocessOutcome {
  /** Exit code; null when the process died from a signal. */
  exitCode: number | null
  /** Terminating signal (e.g. 'SIGTERM'); null on normal exit. */
  signal: NodeJS.Signals | null
}

/** One incremental {@link SubprocessOutputReader.readFrom} read. */
export interface SubprocessOutputRead {
  /** Stream text from the requested offset (the whole retained tail when lossy). */
  text: string
  /** Whole-stream offset to resume from on the next read. */
  nextOffset: number
  /** True when the requested offset slid out of the in-memory tail window. */
  lossy: boolean
  /** Path to the first spill file, when the spill files together hold the complete stream. */
  spillPath?: string
  /** Every spill file of the stream in byte order, under the same condition as `spillPath`. */
  spillPaths?: readonly string[]
}

/** One page of the complete observed stream, decoded. */
export interface SubprocessOutputPage {
  /** The page's decoded text; empty at or past the end of the stream. */
  text: string
  /** Whole-stream byte offset just past the page. */
  nextOffsetBytes: number
  /** Byte length of the complete stream at read time. */
  totalBytes: number
}

/**
 * Cursor-free incremental access to one collected output stream. Offsets are
 * whole-stream byte coordinates owned by the caller, so independent readers
 * cannot consume one another's output; `readFrom(0)` after settlement is the
 * batch result (`lossy` then means the in-memory tail lost its head — the
 * {@link CollectedOutput.truncated} fact).
 */
export interface SubprocessOutputReader {
  /**
   * Read everything captured since `fromByte`. When that offset has slid out
   * of the in-memory tail window the read is `lossy` — it returns the whole
   * retained tail and the gap is only recoverable from the spill file.
   * @param fromByte - whole-stream offset to resume from (a prior read's `nextOffset`; 0 for the first read).
   * @returns the delta text, the next offset, the `lossy` flag, and the spill path when one exists.
   */
  readFrom(fromByte: number): SubprocessOutputRead
  /**
   * Byte length of the complete observed stream so far. Absent on a reader
   * without whole-stream access.
   */
  totalBytes?(): number
  /**
   * Read one page of the COMPLETE observed stream — spill files plus the
   * in-memory tail — in whole-stream byte coordinates. A page that does not
   * reach the end of the stream ends at the last line break that fits, or at
   * a character boundary when none fits, so text never splits a multi-byte
   * character. Absent on a reader without whole-stream access.
   * @param offsetBytes - whole-stream offset to start from.
   * @param maxBytes - page byte budget.
   * @returns the page (empty at or past the end of the stream), or null when bytes before the in-memory tail are no
   *   longer recoverable (no intact spill covers the offset).
   */
  readPage?(offsetBytes: number, maxBytes: number): Promise<SubprocessOutputPage | null>
}

/** Offset-based readers for the streams spawned in collect mode. */
export interface SubprocessCollectedOutputs {
  /** Present iff stdout is a {@link SubprocessCollect}. */
  readonly stdout?: SubprocessOutputReader
  /** Present iff stderr is a {@link SubprocessCollect}. */
  readonly stderr?: SubprocessOutputReader
}

/**
 * A live child process rooted in its own process tree. Collected output
 * remains readable after exit; piped streams belong to the caller.
 *
 * Termination is tree-scoped everywhere: POSIX signals the detached process
 * group (falling back to the direct child when the group is gone), Windows
 * terminates the tree via `taskkill /T`, so helper processes cannot outlive
 * the handle unnoticed.
 */
export interface SubprocessHandle {
  /** Process id (tree root); -1 when the spawn itself failed. */
  readonly pid: number
  /** The child's stdin, present iff spawned with `stdin: 'pipe'`. */
  readonly stdin: Writable | undefined
  /** The child's raw stdout, present iff spawned with `stdout: 'pipe'`. */
  readonly stdout: Readable | undefined
  /** The child's raw stderr, present iff spawned with `stderr: 'pipe'`. */
  readonly stderr: Readable | undefined
  /** Separate caller-owned byte channel when requested; native startup failure may leave it absent. */
  readonly control: Duplex | undefined
  /** Offset-based readers for collect-mode streams (also readable after exit). */
  readonly collected: SubprocessCollectedOutputs
  /** Resolves at process close with exit facts; rejects only for spawn-level failures. */
  readonly done: Promise<SubprocessOutcome>
  /**
   * Begin the SIGTERM → `graceMs` → SIGKILL escalation on the process tree
   * (Windows force-terminates immediately) — the seam's only termination
   * verb. Idempotent, a no-op once the tree is gone (the pid may be reused),
   * and also triggered by the spec's abort signal.
   */
  terminate(): void
  /**
   * Wait until the process tree has exited — the tree, not just the direct
   * child, so a still-running helper is observable before teardown returns.
   * @param signal - optional bound for the wait.
   * @returns `true` when the tree exited, `false` when the signal aborted first.
   */
  waitForExit(signal?: AbortSignal): Promise<boolean>
}

/**
 * Signals supported by the terminal-process primitive. Kept member-identical
 * to `TerminalSignal` in `@deepseek-ai/dsh-terminal` without a cross-seam dependency;
 * change both together.
 */
export type SubprocessTerminalSignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'SIGTSTP' | 'SIGHUP'

/** A fully specified terminal-process spawn. */
export interface SubprocessTerminalSpawnSpec {
  /** Executable and arguments; `argv[0]` is the program. */
  argv: readonly string[]
  /** Working directory in this subprocess provider's execution world. */
  cwd: string
  /** Explicit environment layered after the provider's ambient base. */
  env?: Record<string, string> | undefined
  /**
   * Which ambient environment the terminal inherits (`'scrubbed'` default;
   * see {@link SubprocessSpawnSpec.ambientEnv}). A user terminal and the
   * model-facing shell both run with the full harness environment, so the
   * user's own tools and startup files behave exactly as in their
   * interactive shell.
   */
  ambientEnv?: 'full' | 'scrubbed' | undefined
  /** Initial terminal row count. */
  rows: number
  /** Initial terminal column count. */
  cols: number
  /**
   * Terminal type published as `TERM`, naming the terminfo entry programs in
   * the terminal read their capabilities from. The default `'dumb'` advertises
   * no capabilities at all, which is what a model-facing PTY wants: no colour,
   * no cursor addressing, no full-screen redraw in the transcript. A terminal a
   * person drives needs the opposite — `'xterm-256color'` is what makes clear,
   * colour, and full-screen programs work.
   */
  term?: string | undefined
  /** TERM-to-KILL cleanup grace for the complete terminal session. */
  graceMs: number
  /** Cancellation of terminal allocation; a published handle owns its later lifetime. */
  signal?: AbortSignal | undefined
  /** Metering identity for the terminal session (see {@link SubprocessSpawnSpec.correlation}). */
  correlation?: SubprocessCorrelation | undefined
}

/** Current foreground process-group facts for one terminal. */
export interface SubprocessTerminalForeground {
  /** Foreground process-group id published by the terminal driver. */
  processGroupId: number
  /** Whether the provider can currently prove that group is waiting on terminal input. */
  inputWaiting: boolean
}

/**
 * One live terminal process and its owned OS session. Terminal allocation,
 * foreground-group inspection/signalling, and session-tree cleanup are one
 * deep subprocess primitive because none can be reconstructed from ordinary
 * piped stdio without substrate-specific process control.
 */
export interface SubprocessTerminalHandle {
  /** Top-level terminal process id. */
  readonly pid: number
  /** UTF-8 terminal output bytes in delivery order; ends after queued output when the terminal exits. */
  readonly output: Readable
  /** Resolves when the top-level process exits; rejects only for a live transport failure. */
  readonly done: Promise<SubprocessOutcome>
  /**
   * Write text to the terminal input.
   * @param data - text to deliver without implicit newline conversion.
   */
  write(data: string): Promise<void>
  /** Resize the terminal in its execution world; invalid dimensions reject. */
  resize(cols: number, rows: number): Promise<void>
  /**
   * Inspect the current foreground process group.
   * @returns its id and input-wait fact, or undefined when no foreground group can be resolved.
   */
  inspectForeground(): Promise<SubprocessTerminalForeground | undefined>
  /**
   * Deliver a signal to the current foreground process group.
   * @param signal - permitted terminal signal.
   * @returns the exact group id that received it.
   */
  signalForeground(signal: SubprocessTerminalSignal): Promise<number>
  /**
   * Idempotently terminate every terminal-session member the provider can still observe and await quiescence.
   * After settlement, no write, inspection, or signal call remains in flight.
   * Providers document substrate-specific observability limits.
   */
  terminate(): Promise<void>
}
