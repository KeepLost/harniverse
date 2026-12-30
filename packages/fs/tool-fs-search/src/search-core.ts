/**
 * Shared execution plumbing for the `glob` / `grep` search tools: the
 * package-owned `SEARCH_*` error vocabulary, one runner that spawns the
 * PACKAGED ripgrep binary (`@vscode/ripgrep`) with plain argv vectors, reads its
 * stdout as a stream, and applies the per-run caps; the content-free per-run
 * diagnostics; the post-policy artifact handoff; and workdir-relative path
 * display.
 *
 * Both tools execute as ordinary foreground spawns through `ctx.subprocess` —
 * never `ctx.shell`, never `ctx.shell.start()`, never a model-visible background
 * task. The ripgrep binary ships inside the npm package, so no system `rg`
 * install is required, and no shell layer exists between the argv vector and
 * ripgrep, so no shell quoting is involved.
 *
 * Raw `rg` stdout is an internal transport. The runner owns the stdout pipe,
 * decodes UTF-8 across chunk boundaries, hands text to the caller's record
 * parser as it arrives, and counts raw bytes: output that passes
 * `rawOutputMaxBytes` stops the search at once instead of running to completion.
 * The tools never read spill files. The model-facing recovery artifact is the
 * formatted result saved through `ctx.spillStore.saveText()`
 * ({@link trySaveFormattedResult}).
 *
 * A run that is still going when its time budget ends is stopped and reported
 * {@link SearchRun.incomplete}: the records it produced stay valid, but they
 * are a lower bound, never proof of absence.
 *
 * @module @deepseek-ai/dsh-tool-fs-search/search-core
 */

import { isAbsolute, relative, sep } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { StringDecoder } from 'node:string_decoder'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { RetainedItems } from '@deepseek-ai/dsh-output-retention'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { acceptedDirectCallValue } from './direct-call.ts'

/**
 * Default cap on the complete raw `rg` stdout the tools will parse (the
 * `rawOutputMaxBytes` config), matching Claude Code's ripgrep raw buffer.
 */
export const RAW_OUTPUT_MAX_BYTES = 20_000_000

/**
 * Default cooperative tool-call timeout budget in milliseconds (the `timeoutMs`
 * config), attached to both tool definitions for
 * `@deepseek-ai/dsh-tool-call-timeout-policy` to enforce through `exec.signal`.
 */
export const SEARCH_TIMEOUT_MS = 30_000

/**
 * Default cap in bytes on the retained stderr tail of one search run — a
 * diagnostic excerpt only (the tool never reads a stderr spill path, and the
 * collect disposition requests none).
 */
export const SEARCH_STDERR_MAX_BYTES = 64 * 1024

/** Default terminate grace period for a search process (ms). */
export const SEARCH_GRACE_MS = 3_000

/**
 * Default cap in bytes on one search's serialized `presentationMeta` (the
 * `searchMetaMaxBytes` config). The inline match/path caps already bound the item
 * COUNT, but retained matches of a broad search (many long lines) can still
 * serialize to hundreds of kilobytes, and `meta` is persisted with the session
 * log and re-sent on every request. A deployment's final output budget
 * (`dsh-spill-policy`) only shrinks a result's `content`, never its `meta`, so the
 * projection owns this cap. 64 KiB holds the full default-capped result of a
 * typical search while bounding the pathological one.
 */
export const SEARCH_META_MAX_BYTES = 65_536

/**
 * Time kept free at the end of a search's tool-call budget for turning the
 * records of a stopped run into a result. Together with the seam's terminate
 * grace it must fit before `timeoutMs`, or the cooperative timeout policy's
 * own deadline replaces the result.
 */
export const SEARCH_PARTIAL_FINALIZE_MS = 2_000

/**
 * How long after their spawn still-running search processes are stopped and
 * their run reported incomplete. The reserve for the terminate grace and the
 * result finalization never exceeds half of the budget, so even a small
 * `timeoutMs` leaves the search a usable share; a budget too small for that
 * reserve may still be cut by the timeout policy's own deadline instead.
 * @param timeoutMs - the tool-call budget the tool declares.
 * @param graceMs - the seam's terminate-escalation grace period.
 * @returns the search budget in milliseconds.
 */
export function searchBudgetMs(timeoutMs: number, graceMs: number): number {
  return timeoutMs - Math.min(graceMs + SEARCH_PARTIAL_FINALIZE_MS, timeoutMs / 2)
}

/**
 * Raw bytes consumed between explicit event-loop yields while draining one
 * stdout pipe. Every chunk is parsed synchronously; a run whose output is
 * already buffered would otherwise keep the loop inside promise jobs and delay
 * timers and I/O of every other session on the Host.
 */
const DRAIN_YIELD_BYTES = 256 * 1024

/**
 * Stable, machine-routable codes for search failures. Package-owned (not
 * `FsErrorCode`) because these tools are spawn-backed discovery, not `ctx.fs`
 * provider operations: `SEARCH_INVALID_PATTERN` — ripgrep rejected the regex or
 * glob; `SEARCH_FAILED` — the search could not run or its output could not be
 * parsed (a failed `rg` launch, inaccessible target, signal kill, malformed
 * output); `SEARCH_RAW_OUTPUT_OVERFLOW` — raw `rg` output exceeded
 * `rawOutputMaxBytes`; `SEARCH_ABORTED` — caller cancellation cut the search
 * short; `SEARCH_INCOMPLETE` — the time budget ended first and the caller
 * required a complete result.
 */
export type SearchErrorCode =
  | 'SEARCH_INVALID_PATTERN'
  | 'SEARCH_FAILED'
  | 'SEARCH_RAW_OUTPUT_OVERFLOW'
  | 'SEARCH_ABORTED'
  | 'SEARCH_INCOMPLETE'

/**
 * Typed search failure. Extends {@link HarnessError} so it carries a stable
 * {@link SearchErrorCode} and chains `cause`; the tool registry exposes
 * `{ name, code }` on `isError` results so retry/permission/UI layers can
 * branch without parsing messages.
 */
export class SearchError extends HarnessError {
  override readonly code: SearchErrorCode

  constructor(message: string, code: SearchErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.code = code
  }
}

/** How one search ended, as the diagnostics line reports it. */
export type SearchOutcome = 'complete' | 'incomplete' | 'overflow' | 'aborted' | 'failed'

/** The order a `glob` run requested. */
export type GlobSort = 'none' | 'modified-asc' | 'modified-desc'

/** The stage durations one {@link SearchTrace} reports, in milliseconds. */
export interface SearchTraceDurations {
  /** Start to spawned. */
  spawnMs: number | undefined
  /** Spawned to the first stdout byte. */
  firstOutputMs: number | undefined
  /** Spawned to every process having exited. */
  processMs: number | undefined
  /** Time spent parsing records. */
  parseMs: number
  /** Body returned to post-policy start: the registry's own result processing. */
  finalizeMs: number | undefined
  /** Formatted-result spill save. */
  artifactMs: number | undefined
  /** Start to the final result. */
  totalMs: number | undefined
}

const DURATION_FIELDS = ['spawnMs', 'firstOutputMs', 'processMs', 'parseMs', 'finalizeMs', 'artifactMs', 'totalMs'] as const

/**
 * Content-free facts of one search run: stage durations, sizes, and the
 * outcome. Every field is a count, a duration, or a closed vocabulary term —
 * never a path, a pattern, matched text, or a command line — so the line
 * {@link formatSearchDiagnostics} renders is safe to share as is.
 */
export interface SearchTrace extends SearchTraceDurations {
  readonly tool: 'glob' | 'grep'
  readonly locality: 'local' | 'remote'
  readonly platform: string
  readonly sort: GlobSort
  /** Whether the run applied the project's ignore rules. */
  readonly respectIgnore: boolean
  /** Whether a second enumeration produced the ignore-respecting candidate set. */
  readonly candidates: boolean
  /** `performance.now()` at the run's start, the base of every duration; never reported. */
  readonly startedAt: number
  /** Raw stdout bytes consumed by the primary search. */
  rawBytes: number
  /** Records the run returned. */
  records: number
  /** Records the model-facing text shows inline. */
  shown: number
  outcome: SearchOutcome
  /** The stable error code of a non-complete outcome. */
  errorCode: string | undefined
}

/**
 * Create the trace of one run. Timing starts here.
 * @param tool - the calling tool's name.
 * @param ctx - the plugin context; its subprocess service names the execution world.
 * @param options - the run's order and scope.
 * @returns the trace to pass to {@link runSearch}.
 */
export function startSearchTrace(
  tool: 'glob' | 'grep',
  ctx: Context,
  options: { sort?: GlobSort; respectIgnore: boolean; candidates: boolean },
): SearchTrace {
  return {
    tool,
    // The plugin injects the subprocess service, so the lookup only fails for a bare caller.
    // v8 ignore next -- the inject guarantees the service during a tool call
    locality: ctx.get('subprocess')?.locality ?? 'local',
    platform: process.platform,
    sort: options.sort ?? 'none',
    respectIgnore: options.respectIgnore,
    candidates: options.candidates,
    startedAt: performance.now(),
    rawBytes: 0,
    records: 0,
    shown: 0,
    outcome: 'failed',
    errorCode: undefined,
    spawnMs: undefined,
    firstOutputMs: undefined,
    processMs: undefined,
    parseMs: 0,
    finalizeMs: undefined,
    artifactMs: undefined,
    totalMs: undefined,
  }
}

/**
 * Render one trace as a single log line of `key=value` fields in a fixed
 * order. The fields are drawn from the trace's own closed vocabulary and
 * numbers, so the line carries no search content by construction.
 * @param trace - the completed run's trace.
 * @returns the diagnostics line without a trailing newline.
 */
export function formatSearchDiagnostics(trace: SearchTrace): string {
  const fields = [
    `tool=${trace.tool}`,
    `locality=${trace.locality}`,
    `platform=${trace.platform}`,
    `outcome=${trace.outcome}`,
    ...trace.errorCode !== undefined ? [`error=${trace.errorCode}`] : [],
    `sort=${trace.sort}`,
    `ignore=${trace.respectIgnore ? 'project' : 'none'}`,
    `candidates=${trace.candidates ? 'yes' : 'no'}`,
    `raw_bytes=${trace.rawBytes}`,
    `records=${trace.records}`,
    `shown=${trace.shown}`,
  ]
  for (const field of DURATION_FIELDS) {
    const value = trace[field]
    if (value !== undefined) fields.push(`${field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)}=${Math.round(value)}`)
  }
  return `tool-fs-search: ${fields.join(' ')}`
}

/**
 * Log one run's diagnostics line when the deployment asked for it. The line
 * is content-free by construction ({@link formatSearchDiagnostics}).
 * @param ctx - the plugin context; its logger receives the line.
 * @param trace - the finished run's trace.
 * @param enabled - the `diagnostics` config.
 */
export function reportSearchTrace(ctx: Context, trace: SearchTrace, enabled: boolean): void {
  if (enabled) ctx.logger.info(formatSearchDiagnostics(trace))
}

/** A returned top-level body whose result has not yet passed post-policy. */
interface SearchBodyMark {
  readonly trace: SearchTrace
  readonly bodyDone: number
}

const bodyMarks = new WeakMap<ToolExecution, SearchBodyMark>()

/** Stamp the trace's end and the artifact duration when one was saved. */
function finishSearchTrace(trace: SearchTrace, artifactMs?: number): void {
  trace.artifactMs = artifactMs
  trace.totalMs = performance.now() - trace.startedAt
}

/**
 * Run one tool body under its run's trace. A failed body, and any nested
 * dispatch (which has no post-policy artifact), report the trace at once; a
 * successful top-level body hands its trace to {@link registerSearchPostExecute}
 * so the registry's own result processing and the artifact save are timed too.
 * @param ctx - the plugin context; its logger receives the diagnostics line.
 * @param exec - the tool-execution context.
 * @param trace - the run's trace.
 * @param diagnostics - the `diagnostics` config.
 * @param body - the tool body producing the canonical value.
 * @returns the body's value.
 */
export async function runTracedSearch<T>(
  ctx: Context,
  exec: ToolExecution,
  trace: SearchTrace,
  diagnostics: boolean,
  body: () => Promise<T>,
): Promise<T> {
  try {
    const value = await body()
    if (exec.parent === undefined) {
      bodyMarks.set(exec, { trace, bodyDone: performance.now() })
    } else {
      finishSearchTrace(trace)
      reportSearchTrace(ctx, trace, diagnostics)
    }
    return value
  } catch (error: unknown) {
    finishSearchTrace(trace)
    reportSearchTrace(ctx, trace, diagnostics)
    throw error
  }
}

/** Where the rows the inline cap dropped can be read back. */
export interface SearchResultRecovery {
  /** The saved artifact's locator, or `undefined` when it could not be saved. */
  spillRef: SpillRef | undefined
  /** What was saved, for the footer's locator sentence (e.g. `Full grep result`). */
  saved: string
  /** What could not be saved, for the footer's explanation (e.g. `complete result`). */
  unsaved: string
  /** The narrowing advice that follows an unsaved remainder. */
  narrow: string
}

/**
 * Format the recovery footer: the artifact locator, or the could-not-save
 * explanation with its narrowing advice.
 * @param recovery - the recovery facts.
 * @returns the footer text.
 */
export function recoveryText(recovery: SearchResultRecovery): string {
  return recovery.spillRef !== undefined
    ? `${recovery.saved} stored at: ${recovery.spillRef.locator}. Pass this locator unchanged to the configured artifact reader.`
    : `The ${recovery.unsaved} could not be saved; ${recovery.narrow}`
}

/** How a search tool completes an accepted direct call whose result exceeds the inline cap. */
export interface SearchOverflowPolicy<T> {
  /** The artifact filename hint (e.g. `grep-results.txt`). */
  suggestedName: string
  /** Whether the value exceeds the inline cap and needs an artifact plus rebuilt text. */
  isCapped: (value: T) => boolean
  /** The complete formatted result saved as the artifact. */
  artifact: (value: T) => string
  /** The recovery footer facts once the artifact's fate is known. */
  recovery: (spillRef: SpillRef | undefined, value: T) => SearchResultRecovery
  /** The final model-facing text. */
  render: (exec: ToolExecution, value: T, recovery: SearchResultRecovery) => string
}

/**
 * Register a search tool's `tools/post-execute` step. For an accepted
 * successful top-level call whose value {@link SearchOverflowPolicy.isCapped},
 * it saves the complete formatted result through the spill seam (best effort)
 * and replaces the content with the text that reports the artifact's locator
 * or the unsaved remainder; downstream `additionalContexts` are preserved and
 * a replaced or blocked projection is left alone. The registry stage (body
 * returned to post-policy), the artifact save, and the total are timed onto
 * the run's trace, which is then reported.
 * @param ctx - the plugin context.
 * @param tool - the exact registered definition whose value may be projected.
 * @param diagnostics - the `diagnostics` config.
 * @param policy - the tool's overflow handling.
 */
export function registerSearchPostExecute<T>(
  ctx: Context,
  tool: ToolDefinition,
  diagnostics: boolean,
  policy: SearchOverflowPolicy<T>,
): void {
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const postStart = performance.now()
    const decision = await next()
    const mark = bodyMarks.get(exec)
    // Each search tool registers its own listener; only the run's own tool completes its trace.
    if (mark === undefined || mark.trace.tool !== tool.name) return decision
    const trace = mark.trace
    trace.finalizeMs = postStart - mark.bodyDone
    const value = acceptedDirectCallValue(ctx, tool, exec, result, decision) as T | undefined
    if (value === undefined || !policy.isCapped(value)) {
      finishSearchTrace(trace)
      reportSearchTrace(ctx, trace, diagnostics)
      return decision
    }
    const artifactStart = performance.now()
    const spillRef = await trySaveFormattedResult(ctx, exec, policy.suggestedName, () => policy.artifact(value))
    finishSearchTrace(trace, performance.now() - artifactStart)
    reportSearchTrace(ctx, trace, diagnostics)
    return {
      kind: 'accept',
      content: [{ type: 'text', text: policy.render(exec, value, policy.recovery(spillRef, value)) }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  })
}

/**
 * The retained stderr tail as a diagnostic excerpt, with a truncation note when
 * the subprocess seam dropped bytes.
 */
function stderrExcerpt(stderrText: string, truncated: boolean): string {
  const text = stderrText.trim()
  if (text.length === 0) return ''
  return truncated ? `${text} [stderr truncated]` : text
}

/**
 * Classify a nonzero-exit `rg` run into the search error vocabulary. There is
 * no shell layer, so an exit 127 or shell "command not found" text cannot
 * occur — a launch failure rejects at spawn.
 */
function classifyRunFailure(toolName: string, exitCode: number, stderr: string): SearchError {
  if (/regex parse error|error parsing glob/i.test(stderr)) {
    return new SearchError(`${toolName} pattern rejected by ripgrep: ${stderr}`, 'SEARCH_INVALID_PATTERN')
  }
  return new SearchError(`${toolName} search failed (exit ${exitCode})${stderr.length > 0 ? `: ${stderr}` : ''}`, 'SEARCH_FAILED')
}

function abortedError(toolName: string): SearchError {
  return new SearchError(`${toolName} was aborted before completion (tool timeout or caller cancellation)`, 'SEARCH_ABORTED')
}

function launchFailure(toolName: string, cause: unknown): SearchError {
  return new SearchError(`${toolName} could not start its search command (ripgrep launch failed)`, 'SEARCH_FAILED', { cause })
}

let rgPathPromise: Promise<string> | undefined

/**
 * The packaged ripgrep binary path, resolved lazily once per process.
 *
 * `@vscode/ripgrep` resolves its platform package (`@vscode/ripgrep-<platform>
 * -<arch>`) at module evaluation, so a static import would turn a missing or
 * corrupt platform package (`pnpm install --omit=optional`, partial install)
 * into a failure of the whole Loader composition. Resolving at the call
 * boundary keeps that failure at the first search call as `SEARCH_FAILED` —
 * the package's documented no-load-time-probe contract.
 *
 * @returns the packaged binary's absolute path; the memoized promise rejects
 *   when the platform package cannot be resolved.
 */
export function resolveRgPath(): Promise<string> {
  rgPathPromise ??= import('@vscode/ripgrep').then(module => module.rgPath)
  return rgPathPromise
}

/** One parsed match: the file, the 1-based line number, and the (possibly previewed) line text. */
export interface GrepMatch {
  path: string
  lineNumber: number
  line: string
}

/**
 * Incremental consumer of one search's decoded stdout. The runner calls
 * {@link SearchRecords.push} as text arrives and exactly one of
 * {@link SearchRecords.complete} or {@link SearchRecords.partial} once the
 * processes are gone.
 */
export interface SearchRecords<T> {
  /** Consume one decoded text fragment; it may start or end inside a record. */
  push(text: string): void
  /** Finish a run whose processes exited normally; a trailing incomplete record is malformed output. */
  complete(): T
  /** Finish a run that was stopped; a trailing incomplete record is dropped. */
  partial(): T
}

/** The uniform malformed-output failure: raw `rg` output is an internal transport, so an invalid record fails the search. */
function malformedRecord(detail: string): SearchError {
  return new SearchError(`grep received malformed ripgrep output (${detail})`, 'SEARCH_FAILED')
}

/**
 * Map an `rg` output path to its display form: absolute paths inside the
 * resolved workdir become workdir-relative; everything else (relative output,
 * paths outside the workdir) passes through unchanged. Display-only —
 * returned paths are follow-up-readable in co-located workdir/filesystem
 * deployments where both resolve the same workspace (the documented v1
 * deployment requirement).
 *
 * @param path - one path as ripgrep printed it.
 * @param workdir - the resolved workdir the command ran in; `undefined` keeps every path as printed.
 * @returns the workdir-relative display path when possible, else `path` unchanged.
 */
export function toWorkdirRelative(path: string, workdir: string | undefined): string {
  if (workdir === undefined || !isAbsolute(path)) return path
  const rel = relative(workdir, path)
  if (rel.length === 0) return '.'
  if (rel === '..' || rel.startsWith(`..${sep}`)) return path
  return rel
}

/**
 * Parse `<path> NUL <line-number> NUL <preview> LF` records as they arrive.
 * NUL cannot occur in a filesystem path, and ripgrep's ordinary line printer
 * never puts LF in the preview, so a record ends at the first LF after its
 * second NUL — a path may itself contain LF. Each record is converted to its
 * workdir-relative display path on arrival.
 */
export class GrepRecordParser implements SearchRecords<GrepMatch[]> {
  private pending = ''
  private readonly matches: GrepMatch[] = []

  /** @param workdir - the resolved workdir the command ran in (the display-relativization base). */
  constructor(private readonly workdir: string | undefined) {}

  push(text: string): void {
    const buffer = this.pending + text
    let cursor = 0
    while (true) {
      const pathEnd = buffer.indexOf('\0', cursor)
      // The record is still arriving: its prefix waits for the next fragment.
      if (pathEnd < 0) break
      const lineNumberEnd = buffer.indexOf('\0', pathEnd + 1)
      if (lineNumberEnd < 0) break
      const recordEnd = buffer.indexOf('\n', lineNumberEnd + 1)
      if (recordEnd < 0) break
      this.matches.push(parseGrepRecord(buffer, cursor, pathEnd, lineNumberEnd, recordEnd, this.workdir))
      cursor = recordEnd + 1
    }
    this.pending = cursor === 0 ? buffer : buffer.slice(cursor)
  }

  complete(): GrepMatch[] {
    if (this.pending.length > 0) throw malformedRecord('a record has no line terminator')
    return this.matches
  }

  partial(): GrepMatch[] {
    return this.matches
  }
}

/** Parse the record spanning `[cursor, recordEnd)` of one stdout buffer. */
function parseGrepRecord(
  buffer: string,
  cursor: number,
  pathEnd: number,
  lineNumberEnd: number,
  recordEnd: number,
  workdir: string | undefined,
): GrepMatch {
  if (pathEnd === cursor) throw malformedRecord('a record has an empty path')
  const lineNumberText = buffer.slice(pathEnd + 1, lineNumberEnd)
  if (!/^[1-9]\d*$/.test(lineNumberText)) throw malformedRecord('a record has an invalid line number')
  const line = buffer.slice(lineNumberEnd + 1, recordEnd)
  return {
    path: toWorkdirRelative(buffer.slice(cursor, pathEnd), workdir),
    lineNumber: Number(lineNumberText),
    line: line.endsWith('\r') ? line.slice(0, -1) : line,
  }
}

/**
 * Split a path listing into lines as it arrives. A run whose processes exited
 * normally ends with LF, so a remaining fragment is then a final unterminated
 * line; a stopped run drops it because it may be cut mid-path.
 */
export class PathLineParser implements SearchRecords<string[]> {
  private pending = ''
  private readonly lines: string[] = []

  /** @param workdir - the resolved workdir the command ran in (the display-relativization base). */
  constructor(private readonly workdir: string | undefined) {}

  push(text: string): void {
    const buffer = this.pending + text
    let cursor = 0
    while (true) {
      const end = buffer.indexOf('\n', cursor)
      if (end < 0) break
      this.append(buffer.slice(cursor, end))
      cursor = end + 1
    }
    this.pending = cursor === 0 ? buffer : buffer.slice(cursor)
  }

  complete(): string[] {
    if (this.pending.length > 0) this.append(this.pending)
    return this.lines
  }

  partial(): string[] {
    return this.lines
  }

  private append(line: string): void {
    if (line.length > 0) this.lines.push(toWorkdirRelative(line, this.workdir))
  }
}

/** What one stdout drain measured. */
interface DrainFacts {
  firstOutputMs: number | undefined
  parseMs: number
}

/** One spawned ripgrep process of a search and the parser consuming its stdout. */
interface SearchProcess<T> {
  readonly handle: SubprocessHandle
  readonly records: SearchRecords<T>
  /** True once `handle.done` settled; an unsettled process must be stopped before the runner returns. */
  settled: boolean
  /** True once this process's stdout passed the raw byte cap and it was stopped for it. */
  overflow: boolean
  /** Bytes of stdout read. */
  rawBytes: number
}

/** One ripgrep invocation of a search. */
export interface SearchCommand<T> {
  /** The ripgrep arguments after the service-owned `--no-config`. */
  argv: readonly string[]
  /** The consumer of this invocation's stdout. */
  records: SearchRecords<T>
}

/** What a completed {@link runSearch} hands back. */
export interface SearchRun<T> {
  /** Every command's parsed records, in command order. */
  results: readonly unknown[]
  /** The primary command's parsed records, complete or a stopped run's lower bound. */
  records: T
  /** The resolved working directory the commands ran in. */
  workdir: string
  /** True when the time budget stopped a process; every parser then holds a lower bound. */
  incomplete: boolean
}

/**
 * The directory a search runs in: the calling agent's session cwd, else the
 * host process directory (refused by {@link runSearch} for a remote execution world).
 * @param exec - the tool-execution context.
 * @returns the absolute working directory.
 */
export function searchWorkdir(exec: ToolExecution): string {
  return exec.agent?.session.header.cwd ?? process.cwd()
}

/**
 * Spawn one ripgrep process of a search with the fixed service-owned
 * dispositions: stdout is the caller's pipe, stderr a bounded diagnostic tail.
 * `exec.signal` reaches the seam so an abort starts the terminate escalation.
 * Both launch-time failure domains become `SEARCH_FAILED` with the original
 * as `cause`; an abort already observed by creation time becomes
 * `SEARCH_ABORTED` instead.
 */
async function spawnSearchProcess(
  ctx: Context,
  exec: ToolExecution,
  toolName: string,
  workdir: string,
  command: SearchCommand<unknown>,
  graceMs: number,
  stderrMaxBytes: number,
): Promise<SearchProcess<unknown>> {
  let rgPath: string
  try {
    rgPath = await resolveRgPath()
  } catch (error: unknown) {
    throw launchFailure(toolName, error)
  }
  try {
    const handle = ctx.subprocess.spawn({
      argv: [rgPath, '--no-config', ...command.argv],
      cwd: workdir,
      stdio: {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: { maxBytes: stderrMaxBytes },
      },
      graceMs,
      signal: exec.signal,
    } satisfies SubprocessSpawnSpec)
    const process: SearchProcess<unknown> = { handle, records: command.records, settled: false, overflow: false, rawBytes: 0 }
    void handle.done.then(() => { process.settled = true }, () => { process.settled = true })
    return process
  } catch (error: unknown) {
    // Node's spawn() throws synchronously for a NUL in argv, and the local
    // impl can throw synchronously when the signal aborts between the
    // caller's pre-check and this call.
    if (exec.signal.aborted) throw abortedError(toolName)
    throw launchFailure(toolName, error)
  }
}

/**
 * Read one search process's stdout to the end of its pipe, decoding UTF-8
 * across chunk boundaries and feeding text to the record parser as it
 * arrives. The moment the raw byte count passes `maxBytes` the process tree is
 * terminated and the drain stops: nothing further is parsed, and the runner
 * fails the run as `SEARCH_RAW_OUTPUT_OVERFLOW` once the process is gone. A
 * parser rejection stops the process the same way before it propagates. The
 * drain yields to the event loop at least every {@link DRAIN_YIELD_BYTES} so a
 * large result cannot starve the rest of the Host.
 * @returns whether the first stdout byte was seen, and the time spent parsing.
 */
async function drainStdout<T>(
  process: SearchProcess<T>,
  toolName: string,
  maxBytes: number,
  sinceStart: () => number,
): Promise<DrainFacts> {
  const stream = process.handle.stdout
  if (stream === undefined) {
    // A failed spawn settles `done` with its launch failure; that cause wins
    // over the missing pipe of a process that never ran.
    try {
      await process.handle.done
    } catch (error: unknown) {
      throw launchFailure(toolName, error)
    }
    throw new SearchError('search command produced no stdout pipe', 'SEARCH_FAILED')
  }
  const decoder = new StringDecoder('utf8')
  let firstOutputMs: number | undefined
  let parseMs = 0
  let sinceYield = 0
  const stop = (): void => {
    process.handle.terminate()
    stream.destroy()
  }
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      process.rawBytes += chunk.length
      firstOutputMs ??= sinceStart()
      if (process.rawBytes > maxBytes) {
        process.overflow = true
        stop()
        break
      }
      const parseStart = performance.now()
      process.records.push(decoder.write(chunk))
      parseMs += performance.now() - parseStart
      sinceYield += chunk.length
      if (sinceYield >= DRAIN_YIELD_BYTES) {
        sinceYield = 0
        await yieldToEventLoop()
      }
    }
    const tail = decoder.end()
    if (tail.length > 0) process.records.push(tail)
  } catch (error: unknown) {
    stop()
    throw error
  }
  return { firstOutputMs, parseMs }
}

/** Read one process's retained stderr tail; a missing reader is a provider contract failure. */
function readStderr(toolName: string, process: SearchProcess<unknown>): string {
  const reader = process.handle.collected.stderr
  if (reader === undefined) throw new SearchError(`${toolName} search command produced no collected output streams`, 'SEARCH_FAILED')
  const stderr = reader.readFrom(0)
  return stderrExcerpt(stderr.text, stderr.lossy)
}

/** Whether the process ended through a normal ripgrep exit (with or without results). */
function exitedNormally(outcome: SubprocessOutcome): boolean {
  return outcome.exitCode === 0 || outcome.exitCode === 1
}

/**
 * Run every ripgrep invocation of one search concurrently and return the
 * primary command's parsed records. The working directory is the calling
 * agent's session cwd when available, else `process.cwd()`.
 *
 * The spawns are unconfined (plain `ctx.subprocess` calls), so `--no-config`
 * is prepended: a host `RIPGREP_CONFIG_PATH` (or `rg.conf` next to the
 * binary) can otherwise inject `--pre` and make ripgrep execute an arbitrary
 * preprocessor for every matched file. The tools never read a raw spill path.
 *
 * Exit semantics are tool-owned: exit 0 is success with results, exit 1 is
 * success with zero results, anything else throws a {@link SearchError}.
 * First cause wins: an observed abort is `SEARCH_ABORTED`; output past the
 * byte cap is `SEARCH_RAW_OUTPUT_OVERFLOW`; a process the time budget stopped
 * makes the run {@link SearchRun.incomplete} (a stopped run's records are a
 * lower bound) unless every process still exited normally; another signal
 * kill is `SEARCH_FAILED`; an invalid pattern is `SEARCH_INVALID_PATTERN`.
 * Every process is settled before the runner returns or throws.
 *
 * @param ctx - the plugin context; execution uses its `subprocess` service.
 * @param exec - the tool-execution context; supplies the session cwd and the abort signal.
 * @param commands - the primary search first; a later command is a concurrent pass.
 * @param budgetMs - how long after the spawn the processes are stopped when still running ({@link searchBudgetMs}).
 * @param rawOutputMaxBytes - cap on the raw stdout each process may produce.
 * @param graceMs - the seam's terminate-escalation grace period.
 * @param stderrMaxBytes - cap on the retained stderr diagnostic tail.
 * @param trace - the run's trace; sizes, durations, and the outcome are recorded on it.
 * @returns every command's records, the primary command's records first.
 */
export async function runSearch<T>(
  ctx: Context,
  exec: ToolExecution,
  commands: readonly SearchCommand<unknown>[],
  budgetMs: number,
  rawOutputMaxBytes: number,
  graceMs: number,
  stderrMaxBytes: number,
  trace: SearchTrace,
): Promise<SearchRun<T>> {
  const toolName = trace.tool
  if (exec.signal.aborted) {
    trace.outcome = 'aborted'
    trace.errorCode = 'SEARCH_ABORTED'
    throw abortedError(toolName)
  }
  // The host's process directory does not exist in a remote execution world,
  // so a session without its own cwd fails instead of searching the wrong one.
  if (exec.agent?.session.header.cwd === undefined && ctx.get('subprocess')?.locality === 'remote') {
    throw new SearchError(
      `${toolName} requires a session working directory in a remote execution world (host directories do not exist there)`,
      'SEARCH_FAILED',
    )
  }
  const workdir = searchWorkdir(exec)
  const started = performance.now()
  const sinceStart = (): number => performance.now() - started

  const processes: SearchProcess<unknown>[] = []
  // An object field: the budget timer sets it from a callback TypeScript cannot see.
  const budget = { fired: false }
  let budgetTimer: ReturnType<typeof setTimeout> | undefined
  try {
    for (const command of commands) {
      processes.push(await spawnSearchProcess(ctx, exec, toolName, workdir, command, graceMs, stderrMaxBytes))
    }
    trace.spawnMs = sinceStart()
    // The budget stops the processes directly; the caller's signal stays
    // intact so an upstream cancel is still told apart from this deadline.
    budgetTimer = setTimeout(() => {
      budget.fired = true
      for (const process of processes) process.handle.terminate()
    }, budgetMs)
    const drains = await Promise.all(processes.map(process => drainStdout(process, toolName, rawOutputMaxBytes, sinceStart)))
    const outcomes = await Promise.all(processes.map(async (process) => {
      try {
        return await process.handle.done
      } catch (error: unknown) {
        throw launchFailure(toolName, error)
      }
    }))
    trace.processMs = sinceStart()
    trace.firstOutputMs = (drains[0] as DrainFacts).firstOutputMs
    trace.rawBytes = (processes[0] as SearchProcess<unknown>).rawBytes
    for (const drain of drains) trace.parseMs += drain.parseMs

    // The static narrowing that proves this re-check "always false" cannot see AbortSignal state changes.
    // oxlint-disable-next-line typescript/no-unnecessary-condition
    if (exec.signal.aborted) {
      trace.outcome = 'aborted'
      trace.errorCode = 'SEARCH_ABORTED'
      throw abortedError(toolName)
    }
    const overflow = processes.find(process => process.overflow)
    if (overflow !== undefined) {
      trace.outcome = 'overflow'
      trace.errorCode = 'SEARCH_RAW_OUTPUT_OVERFLOW'
      throw new SearchError(
        `${toolName} produced more raw output than the ${rawOutputMaxBytes}-byte cap allows (${overflow.rawBytes} bytes were read before the search was stopped); narrow pattern, path, or include and retry`,
        'SEARCH_RAW_OUTPUT_OVERFLOW',
      )
    }
    // A process the budget stopped says nothing about the part of the tree it never reached.
    const incomplete = budget.fired && outcomes.some(outcome => !exitedNormally(outcome))
    for (const [index, outcome] of outcomes.entries()) {
      if (budget.fired && !exitedNormally(outcome)) continue
      if (outcome.signal !== null || outcome.exitCode === null) {
        throw new SearchError(`${toolName} search command was killed by signal ${outcome.signal ?? '(unknown)'}`, 'SEARCH_FAILED')
      }
      if (!exitedNormally(outcome)) {
        throw classifyRunFailure(toolName, outcome.exitCode, readStderr(toolName, processes[index] as SearchProcess<unknown>))
      }
    }
    trace.outcome = incomplete ? 'incomplete' : 'complete'
    trace.errorCode = incomplete ? 'SEARCH_INCOMPLETE' : undefined
    const results = processes.map(process => (incomplete ? process.records.partial() : process.records.complete()))
    return { results, records: results[0] as T, workdir, incomplete }
  } catch (error: unknown) {
    if (trace.outcome === 'failed') {
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal may have aborted during the run
      trace.outcome = exec.signal.aborted ? 'aborted' : 'failed'
      trace.errorCode = error instanceof SearchError ? error.code : 'SEARCH_FAILED'
    }
    throw error
  } finally {
    if (budgetTimer !== undefined) clearTimeout(budgetTimer)
    // A failed spawn, a parser rejection, or an abort can leave a process
    // alive; settle every one of them before returning. `terminate()` is
    // never called on a settled handle, whose pid may already be reused.
    for (const process of processes) {
      if (!process.settled) process.handle.terminate()
    }
    await Promise.all(processes.map(process => process.handle.done.catch(() => undefined)))
  }
}

/**
 * Bound one matched-line preview to `maxBytes` (UTF-8 boundary preserved) and
 * mark the cut. The cap is a per-line budget fact; the complete line stays in
 * the searched file for `read`. A line already within the budget is returned
 * as is: ripgrep output is decoded UTF-8, so re-encoding it cannot change it.
 *
 * @param line - the matched line text (trailing newline already stripped).
 * @param maxBytes - the preview budget in bytes.
 * @returns the preview, suffixed with ` (line truncated)` when bytes were cut.
 */
export function previewLine(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return line
  const retainer = new TextRetainer({ kind: 'head', maxBytes })
  retainer.push(line)
  return `${retainer.finish().text} (line truncated)`
}

/**
 * Apply the shared inline cap to a canonical `grep` match list: preview each
 * retained line to `maxLineBytes` and keep the first `maxMatches`. The single
 * retention pass both the model-facing render ({@link module:@deepseek-ai/dsh-tool-fs-search/grep}
 * `formatGrepOutput`) and the search-card projection
 * ({@link module:@deepseek-ai/dsh-tool-fs-search/presentation} `grepSearchMeta`)
 * consume, so text and card never disagree about which matches survived. Only
 * the retained page is previewed; the exact total is the list's length.
 *
 * @param matches - every match the search parsed (the canonical value's matches).
 * @param maxMatches - the inline match cap (the `grepMaxMatches` config).
 * @param maxLineBytes - the per-matched-line preview budget in bytes.
 * @returns the retention outcome over the previewed matches.
 */
export function retainGrepMatches(matches: readonly GrepMatch[], maxMatches: number, maxLineBytes: number): RetainedItems<GrepMatch> {
  return retainHead(matches, maxMatches, match => ({ ...match, line: previewLine(match.line, maxLineBytes) }))
}

/**
 * Apply the shared inline cap to a canonical `glob` path list: keep the first
 * `maxResults`.
 *
 * @param paths - every path the search discovered (the canonical value's paths).
 * @param maxResults - the inline path cap (the `globMaxResults` config).
 * @returns the retention outcome over the paths.
 */
export function retainGlobPaths(paths: readonly string[], maxResults: number): RetainedItems<string> {
  return retainHead(paths, maxResults, path => path)
}

/** Keep the first `maxItems` units, mapping each kept unit through `project`; the exact total is the list's length. */
function retainHead<T, R>(units: readonly T[], maxItems: number, project: (unit: T) => R): RetainedItems<R> {
  const seen = units.length
  const kept = Math.min(seen, maxItems)
  const items: R[] = new Array<R>(kept)
  for (let index = 0; index < kept; index++) items[index] = project(units[index] as T)
  return {
    items,
    truncated: seen > kept,
    seen,
    kept,
    omitted: seen > kept ? { kind: 'exact', count: seen - kept } : { kind: 'none' },
  }
}

/**
 * Best-effort save of one COMPLETE formatted search result through
 * `ctx.spillStore.saveText()` — the model-facing recovery path for a capped
 * result. `spillStore` is read with `ctx.get()` (not static inject) because
 * formatted-result spill is optional; the spill owner is the calling agent's
 * session header id and the source is the tool execution identity. A missing
 * backend, a call with no session owner, or a `saveText()` rejection logs a
 * warning and returns `undefined` — the caller keeps the inline result and
 * reports that the complete result could not be saved; search success never
 * turns into `isError` because spill storage is unavailable.
 *
 * @param ctx - the plugin context; `spillStore` is looked up opportunistically.
 * @param exec - the tool-execution context; supplies the owning session, tool name, and call id.
 * @param suggestedName - the backend-sanitized filename hint (e.g. `grep-results.txt`).
 * @param content - produces the complete formatted result; it runs only once the save can proceed, so a result
 *   that cannot be saved is never formatted.
 * @returns the saved spill reference, or `undefined` when the result could not be saved.
 */
export async function trySaveFormattedResult(
  ctx: Context,
  exec: ToolExecution,
  suggestedName: string,
  content: () => string,
): Promise<SpillRef | undefined> {
  const sessionId = exec.agent?.session.header.id
  if (sessionId === undefined) {
    ctx.logger.warn(`tool-fs-search: no session owner for ${exec.name} result; complete result not saved`)
    return undefined
  }
  const spillStore = ctx.get('spillStore')
  if (!spillStore) {
    ctx.logger.warn(`tool-fs-search: no ctx.spillStore backend loaded; complete ${exec.name} result not saved`)
    return undefined
  }
  const save: SaveTextSpill = {
    signal: exec.signal,
    owner: { sessionId },
    source: { toolName: exec.name, callId: exec.callId, label: 'result' },
    suggestedName,
    content: content(),
  }
  try {
    return await spillStore.saveText(save)
  } catch (error: unknown) {
    // Best-effort: a storage failure must never fail the search or hide the
    // inline result — the footer reports the unsaved remainder instead.
    ctx.logger.warn(`tool-fs-search: saveText failed for ${exec.name}: ${String(error)}; complete result not saved`)
    return undefined
  }
}
