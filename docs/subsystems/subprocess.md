# Subprocess

English | [中文](subprocess.zh.md)

The subprocess seam is split across a Service Definition ([dsh-subprocess](../../packages/subprocess/subprocess), `ctx.subprocess`) and Service Provider ([dsh-subprocess-local](../../packages/subprocess/subprocess-local)); its Consumers are other capability seams and out-of-process backends: the [bash executor family](shell.md) uses collected batch output, LSP uses raw protocol pipes, the PTY backend uses the terminal primitive, and the ACP subagent backend uses piped ndjson plus inherited stderr. This seam owns the managed `DSH_*` environment namespace, the shared ambient base (`scrubbedParentEnv`), and the `CollectedOutput` shape; [dsh-shell](../../packages/shell/shell) re-exports the vocabulary so bash consumers keep one import root.

Source: [`packages/subprocess/subprocess/src/types.ts`](../../packages/subprocess/subprocess/src/types.ts) and [`packages/subprocess/subprocess/src/index.ts`](../../packages/subprocess/subprocess/src/index.ts)

## Executable lookup

One provider's spawn working directories, executable paths, ordinary processes, and terminal sessions inhabit the same path and process namespace as the mounted filesystem provider. `resolveExecutable(command, env?, signal?)` verifies absolute executable paths or resolves bare names through the provider's scrubbed `PATH` plus deliberate overrides.

## Managed environment namespace and captured output

`DSH_*` variables are Harness-owned child-process facts; implementations discard ambient `DSH_*` names before the caller's explicit `env` merges, so a current fact arrives only as a deliberate string entry, while an explicit `undefined` tombstone removes an ordinary ambient value. The ambient base itself drops only `DSH_*` and proxy names: the user's credentials reach a child exactly as the shell has them, and nothing the harness runs is redacted ([unredacted child environments Agent Note](../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)). Each collected stream reports its truncation and spill-recovery state through `CollectedOutput`.

```ts type-equiv
/** One environment key inside the managed {@link DSH_ENV_PREFIX} namespace. */
type DshEnvironmentKey = `${typeof DSH_ENV_PREFIX}${string}`
```

```ts type-equiv
/** Trusted DeepSeek Harness variables for one child-process execution. */
type DshEnvironment = Readonly<Record<DshEnvironmentKey, string>>
```

```ts type-equiv
/** One captured stream: the (possibly truncated) text plus recovery info. */
interface CollectedOutput {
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
```

## Node-shaped stdio dispositions

Each stream's disposition is explicit, chosen per consumer: raw pipes for protocol framing (LSP JSON-RPC, ACP ndjson), inherit for pass-through diagnostics, and collect mode for bounded batch output — with the spill file optional, so a diagnostic tail (a language server's stderr) buffers without leaving files behind.

```ts type-equiv
/**
 * stdin disposition. `'ignore'` leaves fd 0 on `/dev/null`; `'pipe'` exposes
 * {@link SubprocessHandle.stdin} for the caller's ongoing protocol writes;
 * `{ data }` writes the bytes and closes (the batch shape).
 */
type SubprocessStdinMode = 'ignore' | 'pipe' | { readonly data: string }
```

```ts type-equiv
/**
 * Bounded in-memory collection for one output stream, with an optional
 * full-stream spill file. Omitting `spill` keeps only the in-memory tail —
 * the diagnostic-tail shape (a language server's stderr); including it makes
 * the complete stream recoverable up to its cap (the bash tool shape).
 */
interface SubprocessCollect {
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
```

Collected output decodes through [`dsh-fs-codec`](../../packages/fs/fs-codec/README.md) over whole retained windows: the default UTF-8 spec matches the historical collector except that an incomplete trailing sequence stays unread until more bytes or stream end arrive, so a returned `nextOffset` may sit before the newest retained byte and incremental reads never split a character. The `mixed` spec judges line by line — valid UTF-8 lines stay UTF-8, and only an invalid line decodes through the stream's legacy code pages (PowerShell: host OEM then ANSI; bash: the child's final locale charset). A window resumed from a foreign offset that starts mid-character decodes that leading fragment as UTF-8 rather than falling back, because several legacy lead bytes overlap the UTF-8 continuation range. The executors derive the spec from host priors (`pwshOutputDecoding`, `bashOutputDecoding`); UTF-8 hosts keep byte-identical output.

```ts type-equiv
/**
 * stdout/stderr disposition. `'pipe'` exposes the raw `Readable` for the
 * caller's protocol decoding; `'inherit'` passes the parent's descriptor
 * through (child diagnostics land on the harness's own stream); a
 * {@link SubprocessCollect} object buffers boundedly with offset-based reads.
 */
type SubprocessOutputMode = 'pipe' | 'inherit' | SubprocessCollect
```

```ts type-equiv
/** Per-stream stdio dispositions, all explicit — this seam applies no defaults. */
interface SubprocessStdio {
  stdin: SubprocessStdinMode
  stdout: SubprocessOutputMode
  stderr: SubprocessOutputMode
  /** Request a separate byte-mode duplex channel; omission creates none. */
  control?: 'pipe'
}
```

## The fully-explicit spawn spec

The seam applies no defaults: every disposition, limit, and directory is explicit on the spec, so the caller's own config — not a hidden subprocess-service default — decides them. `argv` is never shell-interpreted.

```ts type-equiv
/**
 * A fully-specified spawn request. This seam applies no defaults: every
 * disposition, limit, and directory is explicit, so the caller's own config —
 * not a hidden subprocess-service default — decides them (the `dsh-shell`
 * request/spec split is the owning template).
 */
interface SubprocessSpawnSpec {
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
```

## Handles: streams, readers, and tree-scoped termination

A spawn returns a live handle immediately. Collect-mode readers take whole-stream byte offsets and never consume, so independent readers cannot steal one another's deltas; piped streams belong to the caller. Termination is tree-scoped on every platform: `terminate()` — the only termination verb — escalates SIGTERM→grace→SIGKILL, and `waitForExit()` observes the whole tree — enough for a consumer to build its own teardown ladder (the ACP backend's stdin-EOF-first `disposeAcpChild` is the template).

```ts type-equiv
/**
 * A live child process rooted in its own process tree. Collected output
 * remains readable after exit; piped streams belong to the caller.
 *
 * Termination is tree-scoped everywhere: POSIX signals the detached process
 * group (falling back to the direct child when the group is gone), Windows
 * terminates the tree via `taskkill /T`, so helper processes cannot outlive
 * the handle unnoticed.
 */
interface SubprocessHandle {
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
```

```ts type-equiv
/**
 * Cursor-free incremental access to one collected output stream. Offsets are
 * whole-stream byte coordinates owned by the caller, so independent readers
 * cannot consume one another's output; `readFrom(0)` after settlement is the
 * batch result (`lossy` then means the in-memory tail lost its head — the
 * {@link CollectedOutput.truncated} fact).
 */
interface SubprocessOutputReader {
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
```

```ts type-equiv
/** One page of the complete observed stream, decoded. */
interface SubprocessOutputPage {
  /** The page's decoded text; empty at or past the end of the stream. */
  text: string
  /** Whole-stream byte offset just past the page. */
  nextOffsetBytes: number
  /** Byte length of the complete stream at read time. */
  totalBytes: number
}
```

```ts type-equiv
/** One incremental {@link SubprocessOutputReader.readFrom} read. */
interface SubprocessOutputRead {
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
```

```ts type-equiv
/** Offset-based readers for the streams spawned in collect mode. */
interface SubprocessCollectedOutputs {
  /** Present iff stdout is a {@link SubprocessCollect}. */
  readonly stdout?: SubprocessOutputReader
  /** Present iff stderr is a {@link SubprocessCollect}. */
  readonly stderr?: SubprocessOutputReader
}
```


## Outcomes carry exit facts only

`done` reports Node's close-event vocabulary and no cause classification — the service kills on abort but never decides why (the caller reads the deadline signal it owns, e.g. the bash executor's `timedOut`/`aborted` split). Collected output stays readable through `handle.collected` after settlement, so batch and streaming callers share one access path.

```ts type-equiv
/**
 * Exit facts of one closed process — Node's `close`-event vocabulary.
 * Deliberately carries NO timeout or cancellation classification (the caller
 * reads the signal it owns to classify causes) and NO output: collected
 * streams stay readable through {@link SubprocessHandle.collected} after
 * settlement, so batch and streaming callers share one access path.
 */
interface SubprocessOutcome {
  /** Exit code; null when the process died from a signal. */
  exitCode: number | null
  /** Terminating signal (e.g. 'SIGTERM'); null on normal exit. */
  signal: NodeJS.Signals | null
}
```

## Terminal-process primitive

`spawnTerminal(spec)` is the non-pipe process primitive. The provider allocates the controlling terminal and owns UTF-8 text transport, foreground-process-group inspection and signalling, and one awaited TERM-to-KILL operation that reaches quiescence for every session member the provider can still observe; providers document substrate-specific observability limits. The local provider fences every adopted process by pid plus start identity: Linux reads `/proc` start ticks, macOS reads `ps` start text, and Windows reads `GetProcessTimes` creation time while enumerating Toolhelp32 process trees. The PTY backend remains responsible for prompt detection, readiness inference, scrollback, sandbox policy, and persistent-session ownership; ordinary `spawn()` cannot reconstruct controlling-terminal semantics.

The terminal spec fully specifies argv, cwd, environment overrides, dimensions, cleanup grace, and optional allocation cancellation. Its handle exposes `pid`, ordered output, `done`, `write`, `inspectForeground`, `signalForeground`, and awaited `terminate`; the exact public shapes are generated into the [`ctx.subprocess` service catalog](#ctxsubprocess--subprocessruntime-abstract-seam).

## Service behavior

The abstract [`SubprocessRuntime`](../../packages/subprocess/subprocess/src/index.ts) Service Definition specifies execution-world coordinates, executable lookup, ordinary `spawn`, and `spawnTerminal`. [`LocalSubprocessRuntime`](../../packages/subprocess/subprocess-local/src/index.ts) provides them with detached process trees, per-disposition wiring, the isolated ambient environment, `node-pty`, platform process inspection, and terminate-and-join disposal. See [`dsh-subprocess`](../../packages/subprocess/subprocess/README.md) for the Service Definition contract and [`dsh-subprocess-local`](../../packages/subprocess/subprocess-local/README.md) for local mechanics.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxsubprocess--subprocessruntime-abstract-seam"></a>

### `ctx.subprocess` — `SubprocessRuntime` (abstract seam)

Abstract subprocess service. Subclass, implement spawn, and load the subclass as a plugin — it registers as `ctx.subprocess` (one implementation per context; loading a second throws, which is cordis' standard duplicate-service behavior).

Implementations must honor these semantics:

- Executable paths belong to one execution world shared with the mounted filesystem provider.
- spawn returns immediately with a live handle; `done` resolves at process close with exit facts and rejects only for spawn-level failures.
- Collect-mode readers are offset-based and non-consuming, so independent readers never consume one another's output; lossy reads report truncation and the spill file holding the complete stream when one exists. Piped streams are handed to the caller raw and never buffered here.
- SubprocessHandle.terminate (and the spec's abort signal) escalates SIGTERM→grace→SIGKILL — the only termination verb — tree-scoped on every platform. SubprocessHandle.waitForExit observes whole-tree liveness, so a consumer-owned teardown ladder can hold each tier on real quiescence.
- Disposal of the service terminates all still-running managed processes and awaits their exit.
- spawnTerminal owns terminal allocation, text transport, foreground groups, signalling, and whole-session quiescence behind one awaited termination method; readiness and persistent-shell policy stay in the PTY consumer. Its output stream ends after queued terminal output when the top-level process exits.

```ts cordis-catalog
/**
 * Resolve one configured executable in this provider's execution world.
 * Absolute paths are verified; bare names use the provider's scrubbed PATH
 * plus explicit environment overrides. Relative paths containing separators
 * are rejected: the resolution base is undefined, so providers fail loud
 * instead of guessing.
 * @param command - absolute executable path or bare PATH name.
 * @param env - explicit environment entries used for lookup.
 * @param signal - aborts remote or local lookup.
 * @returns a canonical executable path.
 */
abstract resolveExecutable( command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal, ): Promise<string>

/**
 * Start one managed child process from a fully-specified spec; this seam
 * applies no defaults.
 * @param spec - argv, directory, stdio dispositions, grace, cancellation, and environment.
 * @returns the live process handle (streams/readers, signalling, outcome promise).
 */
abstract spawn(spec: SubprocessSpawnSpec): SubprocessHandle

/**
 * Allocate a real terminal and start one owned process session. This is the
 * only non-pipe process primitive: implementations own terminal byte I/O,
 * foreground groups, signals, and complete session-tree cleanup.
 * @param spec - fully specified argv, cwd, environment, dimensions, grace, and allocation cancellation.
 * @returns the live terminal handle after allocation succeeds.
 */
abstract spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle>
```

Source: [`packages/subprocess/subprocess/src/index.ts:182`](../../packages/subprocess/subprocess/src/index.ts)

<a id="subprocess-events"></a>

### `subprocess/*` events

<a id="subprocessexited--emit"></a>

#### `subprocess/exited` — emit

One metered spawn's tree fully exited. Follows the matching `subprocess/spawned` for the same command id.

```ts cordis-catalog
/**
 * One metered spawn's tree fully exited. Follows the matching
 * `subprocess/spawned` for the same command id.
 * @param event - the settled spawn's correlation, handle, and outcome.
 * @mode emit
 */
'subprocess/exited'(event: SubprocessMeteredExit): void
```

Source: [`packages/subprocess/subprocess/src/index.ts:111`](../../packages/subprocess/subprocess/src/index.ts)

<a id="subprocessspawned--emit"></a>

#### `subprocess/spawned` — emit

One metered spawn started: a process spawned with a SubprocessCorrelation is now live. Providers that cannot meter (remote sandboxes without host-side /proc) simply never emit this family; metering consumers must treat silence as "not metered here".

```ts cordis-catalog
/**
 * One metered spawn started: a process spawned with a
 * {@link SubprocessCorrelation} is now live. Providers that cannot meter
 * (remote sandboxes without host-side /proc) simply never emit this
 * family; metering consumers must treat silence as "not metered here".
 * @param event - the live spawn's correlation and handle.
 * @mode emit
 */
'subprocess/spawned'(event: SubprocessMeteredSpawn): void
```

Source: [`packages/subprocess/subprocess/src/index.ts:104`](../../packages/subprocess/subprocess/src/index.ts)

<a id="subprocessterminal-exited--emit"></a>

#### `subprocess/terminal-exited` — emit

One metered terminal session fully exited.

```ts cordis-catalog
/**
 * One metered terminal session fully exited.
 * @param event - the settled terminal session's correlation, handle, and outcome.
 * @mode emit
 */
'subprocess/terminal-exited'(event: SubprocessMeteredTerminalExit): void
```

Source: [`packages/subprocess/subprocess/src/index.ts:124`](../../packages/subprocess/subprocess/src/index.ts)

<a id="subprocessterminal-spawned--emit"></a>

#### `subprocess/terminal-spawned` — emit

One metered terminal session became live (PTY spawns carry their own POSIX session; metering attributes by session id, not process group).

```ts cordis-catalog
/**
 * One metered terminal session became live (PTY spawns carry their own
 * POSIX session; metering attributes by session id, not process group).
 * @param event - the live terminal session's correlation and handle.
 * @mode emit
 */
'subprocess/terminal-spawned'(event: SubprocessMeteredTerminalSpawn): void
```

Source: [`packages/subprocess/subprocess/src/index.ts:118`](../../packages/subprocess/subprocess/src/index.ts)
<!-- END GENERATED cordis-surface -->
