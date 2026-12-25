/**
 * Bounded output tails and private spill files shared by process providers:
 * the in-memory tail window, the rolling spill files with paged reads over
 * the complete stream, and the shared private spill directory.
 * @module dsh-subprocess-local/output
 */

import { randomBytes } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type {
  CollectedOutput,
  SubprocessOutputDecoding,
  SubprocessOutputPage,
  SubprocessOutputRead,
} from '@deepseek-ai/dsh-subprocess'
import { decodeOutputWindow } from '@deepseek-ai/dsh-fs-codec'
import { resolveRunTempDir } from '@deepseek-ai/dsh-home-paths'

let spillCounter = 0
let defaultSpillDir: string | undefined

/**
 * How many cursor resume offsets one collector remembers. Each reading cursor
 * keeps one entry while it reads, so the model cursor, a tap pump, and a
 * settlement re-read coexist; a cursor crowded out by newer ones is later
 * judged like any foreign offset.
 */
const CURSOR_OFFSET_MEMORY = 4

/**
 * The default spill location: a private (0700) per-process directory under
 * the run-time temp root (the OS temp directory, or `tmp` under the harness
 * home when the OS temp area is unusable), created lazily. Predictable
 * world-readable paths would let other local users read command output or
 * pre-create symlinks. The directory is created once per process and never
 * recreated: when an external temporary-file cleaner removes it while empty,
 * the next spill open fails and the collector degrades to its in-memory tail.
 * @returns the absolute private spill directory for this process.
 */
export function privateSpillDir(): string {
  defaultSpillDir ??= mkdtempSync(join(resolveRunTempDir(), 'dsh-subprocess-'))
  return defaultSpillDir
}

/**
 * Receives one spill failure so the owner can log it through its own logger.
 * Called at most once per collector, after the incomplete file has been
 * discarded and the in-memory tail has kept collecting.
 * @param error - the `node:fs` failure from opening, appending to, or rolling the spill files.
 * @param label - the stream label of the collector that failed.
 */
export type SpillFailureReporter = (error: unknown, label: string) => void

/** Spill storage for one collected stream; `undefined` means tail-only collection. */
export interface SpillOptions {
  /**
   * Byte cap for ONE spill file. A stream that reaches the cap rolls to a
   * further file, so every byte that leaves the in-memory tail stays
   * recoverable from the spill files.
   */
  maxBytes: number
  /** Private directory receiving the spill files. */
  dir: string
  /** Owner-side report of a spill open, write, or roll failure. */
  onFailure: SpillFailureReporter
}

/**
 * The reporter used when no owner supplies one: a bare caller has no plugin
 * logger, and the failure must still reach the process diagnostics.
 * @param error - the spill failure.
 * @param label - the failed stream label.
 */
export function reportSpillFailureToStderr(error: unknown, label: string): void {
  process.stderr.write(`dsh-subprocess-local: ${label} spill failed; only the in-memory tail is retained: ${String(error)}\n`)
}

/** Inputs a managed native process needs before its output streams are bound. */
export interface ManagedProcessBinding {
  /** Directory receiving spill files. */
  spillDir: string
  /** Receives a spill open or write failure. */
  onSpillFailure: SpillFailureReporter
}

/**
 * Prepare fallible output storage before starting a managed native process.
 * This is the explicit resolve step for spill inputs: the spill directory
 * defaults to the private per-process directory, and the failure reporter
 * defaults to a stderr line when the caller has no logger.
 * @param internals - optional caller-owned spill directory and failure reporter.
 * @returns binding inputs whose spill directory is ready for use.
 */
export function prepareManagedProcessBinding(
  internals: { spillDir?: string; onSpillFailure?: SpillFailureReporter } = {},
): ManagedProcessBinding {
  return {
    spillDir: internals.spillDir ?? privateSpillDir(),
    onSpillFailure: internals.onSpillFailure ?? reportSpillFailureToStderr,
  }
}

/**
 * One spill file and the whole-stream byte range it holds. A stream's files
 * are contiguous from byte 0, and every file but the last holds exactly the
 * spill cap.
 */
interface SpillSegment {
  /** Absolute path of the file. */
  readonly path: string
  /** Whole-stream byte offset of the file's first byte. */
  readonly start: number
  /** Whole-stream byte offset just past the file's last byte. */
  end: number
}

/** A spill file while it is open for appending. */
interface OpenSpill {
  /** Descriptor receiving the stream's bytes. */
  readonly fd: number
  /** The file's tracked range, which is also the collector's last segment. */
  readonly segment: SpillSegment
}

/**
 * Read one byte range of a spill file through a short-lived private
 * descriptor, so the still-open last file (writes are synchronous) and a
 * sealed one read alike.
 * @param segment - the file and its tracked byte range.
 * @param from - whole-stream offset of the first byte to read.
 * @param end - whole-stream offset just past the last byte to read.
 * @returns the range's bytes, or `undefined` when the file no longer holds them.
 */
function readSpillRange(segment: SpillSegment, from: number, end: number): Buffer | undefined {
  let fd: number
  try {
    fd = openSync(segment.path, 'r')
  } catch {
    // ENOENT (a temporary-file cleaner removed the file), EISDIR, EACCES: the range is no longer recoverable.
    return undefined
  }
  const bytes = Buffer.allocUnsafe(end - from)
  try {
    let read = 0
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, from - segment.start + read)
      // A file shorter than its tracked range lost bytes: it no longer covers them.
      if (count === 0) return undefined
      read += count
    }
    return bytes
  } catch {
    // A read fault leaves the range as unrecoverable as a missing file.
    return undefined
  } finally {
    try {
      closeSync(fd)
    } catch {
      // A failed close of a read-only descriptor leaks one descriptor; the bytes were already read.
    }
  }
}

/**
 * Collects one stream with a bounded in-memory tail. With spill options, on
 * first overflow a spill file is created and every chunk (already-collected
 * ones included) is appended there from then on; a file that reaches
 * {@link SpillOptions.maxBytes} is closed and kept while the stream rolls to
 * a further file, so every byte that leaves the in-memory tail stays
 * recoverable from the spill files. Without spill options, only the
 * in-memory tail is ever retained (the diagnostic-tail shape — a language
 * server's stderr).
 *
 * Spilling is best-effort: a spill open, write, or roll failure discards the
 * incomplete file, reports once through {@link SpillOptions.onFailure}, and
 * never interrupts in-memory collection, because `push()` runs inside the
 * stream's `'data'` listener where a thrown error would become an uncaught
 * exception. Files that already completed stay on disk and remain readable
 * page by page, while `spillPath` and `spillPaths` are withheld: no file set
 * holds the complete stream any more.
 *
 * Tail-keep rationale (pi/OpenCode): errors and final results cluster at the
 * end of command output; the spill files cover the head.
 */
export class OutputCollector {
  private chunks: Buffer[] = []
  private bytes = 0
  private dropped = false
  /** Every spill file in byte order; the open one, while any, is the last. */
  private spills: SpillSegment[] = []
  private open: OpenSpill | undefined
  /**
   * Spilling is off for the rest of the stream: unconfigured, or a failure
   * left bytes unrecoverable. `spillPath` and `spillPaths` are withheld then.
   */
  private spillDisabled: boolean
  /** The descriptor of a discarded file whose close failed; `seal` retries that close once. */
  private strayFd: number | undefined
  /** Total bytes ever pushed (not just retained). */
  private total = 0
  /** Whether the stream has ended (final decodes release held-back tails). */
  private ended = false
  /** The offsets the reading cursors resume from, most recently used last; each is a sequence boundary this collector produced. */
  private cursorOffsets: number[] = []

  /**
   * @param maxBytes - in-memory tail cap in bytes.
   * @param label - stream label used in spill file names and failure reports.
   * @param spill - spill storage; omit for tail-only collection.
   * @param decoding - output decoding; omitted means UTF-8.
   */
  constructor(
    private readonly maxBytes: number,
    private readonly label: string,
    private readonly spill: SpillOptions | undefined,
    private readonly decoding: SubprocessOutputDecoding = { kind: 'utf-8' },
  ) {
    this.spillDisabled = spill === undefined
  }

  /**
   * Ingest one stream chunk, counting it toward the whole-stream total. On
   * first overflow of the in-memory cap a spill file is opened (when spilling
   * is enabled) and every chunk (already-collected ones included) is appended
   * there from then on, rolling to a further file each time the spill cap is
   * reached; the in-memory tail then drops whole chunks from its head (or
   * the head of a single over-cap chunk) until it fits the cap again.
   * @param chunk - the raw bytes from one stream 'data' event.
   */
  push(chunk: Buffer): void {
    this.total += chunk.length
    const overflows = this.bytes + chunk.length > this.maxBytes
    const spill = this.spill
    if (spill !== undefined && !this.spillDisabled && (overflows || this.open !== undefined)) this.spillAll(spill, chunk)
    this.chunks.push(chunk)
    this.bytes += chunk.length
    while (this.bytes > this.maxBytes) {
      const head = this.chunks[0] as Buffer
      const excess = this.bytes - this.maxBytes
      if (head.length <= excess) {
        // Drop the whole head chunk (length ≥ 1 is guaranteed while over cap).
        this.chunks.shift()
        this.bytes -= head.length
      } else {
        // Trim the head so the retained window is byte-exact at the cap — a
        // diagnostic tail (an LSP server's stderr) must hold the LAST
        // maxBytes regardless of how the stream was chunked.
        this.chunks[0] = head.subarray(excess)
        this.bytes -= excess
      }
      this.dropped = true
    }
  }

  /**
   * Open the spill lazily and append `chunk` (and any prior chunks once).
   * Runs inside the stream's `'data'` listener, so every filesystem failure is
   * contained here: the file being written is discarded, reported once, and
   * collection continues with the in-memory tail alone.
   */
  private spillAll(spill: SpillOptions, chunk: Buffer): void {
    try {
      if (this.open === undefined) {
        this.openSpill(spill)
        for (const prior of this.chunks) this.spillWrite(spill, prior)
      }
      this.spillWrite(spill, chunk)
    } catch (error) {
      // ENOENT (spill directory removed by a temp cleaner), EACCES/EPERM,
      // EMFILE, or ENOSPC: the spill file is a recovery aid, not a
      // precondition of collection.
      this.discardOpenSpill()
      spill.onFailure(error, this.label)
    }
  }

  /**
   * Create the next spill file at the whole-stream offset where the previous
   * one ended — byte 0 for the first, which also receives the chunks held in
   * memory before the tail first overflowed.
   */
  private openSpill(spill: SpillOptions): OpenSpill {
    // Random suffix + O_EXCL + no-follow-equivalent ('wx' fails on any
    // existing path, symlink or not) + owner-only mode: defeats spill-path
    // prediction and symlink planting in shared tmp dirs.
    const path = join(
      spill.dir,
      `dsh-subprocess-${process.pid}-${++spillCounter}-${randomBytes(6).toString('hex')}-${this.label}.log`,
    )
    const start = this.spills.at(-1)?.end ?? 0
    const open: OpenSpill = { fd: openSync(path, 'wx', 0o600), segment: { path, start, end: start } }
    this.open = open
    this.spills.push(open.segment)
    return open
  }

  /**
   * Append `bytes` to the open spill file, rolling to a fresh file each time
   * the cap is reached: the full file is closed and kept, and the remainder
   * of a chunk larger than the cap continues in the next file.
   */
  private spillWrite(spill: SpillOptions, bytes: Buffer): void {
    let offset = 0
    while (offset < bytes.length) {
      const open = this.open ?? this.openSpill(spill)
      const room = spill.maxBytes - (open.segment.end - open.segment.start)
      if (room <= 0) {
        // A fresh file that cannot take one byte never fills: fail the spill instead of rolling forever.
        if (open.segment.end === open.segment.start) throw new Error(`spill maxBytes must be positive, got ${spill.maxBytes}`)
        // A failed close leaves the file open here, so the discard below removes it.
        closeSync(open.fd)
        this.open = undefined
        continue
      }
      const end = Math.min(bytes.length, offset + room)
      const written = writeSync(open.fd, bytes.subarray(offset, end))
      if (written === 0) throw new Error('spill write made no progress')
      open.segment.end += written
      offset += written
    }
  }

  /**
   * Stop spilling for the rest of the stream and remove the file whose bytes
   * can no longer be trusted. Files that already completed stay on disk.
   */
  private discardOpenSpill(): void {
    const open = this.open
    this.open = undefined
    this.spillDisabled = true
    if (open === undefined) return
    this.spills.pop()
    try {
      closeSync(open.fd)
    } catch {
      // Retain the descriptor so seal can retry the failed close.
      this.strayFd = open.fd
    }
    try {
      unlinkSync(open.segment.path)
    } catch {
      // A failed unlink leaves at most one capped file behind, never an unbounded file.
    }
  }

  /**
   * Incremental read in whole-stream byte coordinates: returns everything
   * pushed since `fromByte`. When `fromByte` has already slid out of the
   * in-memory tail window, the read is `lossy` — it returns the whole
   * retained tail and the gap is only recoverable from the spill files.
   * Decoding honors the collect spec (per-line legacy fallback under
   * `mixed`); an incomplete trailing sequence stays unread until more bytes
   * or stream end arrive, so `nextOffset` may be smaller than the newest
   * retained byte. The offsets returned to the cursors this collector
   * remembers are sequence boundaries; resuming from a foreign offset can
   * slice a multi-byte character, and the decoder treats that leading
   * fragment as UTF-8.
   * @param fromByte - whole-stream offset to resume from (a prior read's `nextOffset`; 0 for the first read).
   * @returns the delta text, the offset for the next read, the `lossy` flag, and the spill paths while the files hold the complete stream.
   */
  readFrom(fromByte: number): SubprocessOutputRead {
    const windowStart = this.total - this.bytes
    const buffer = Buffer.concat(this.chunks)
    const lossy = fromByte < windowStart
    const slice = lossy ? buffer : buffer.subarray(fromByte - windowStart)
    const decoded = decodeOutputWindow(slice, this.decoding, {
      final: this.ended,
      alignedSlice: fromByte === 0 || this.resumeCursor(fromByte),
    })
    const nextOffset = Math.max(fromByte, fromByte + decoded.consumedTo)
    this.resumeCursor(nextOffset)
    return {
      text: decoded.text,
      nextOffset,
      lossy,
      ...this.spillFields(),
    }
  }

  /**
   * Record `offset` as the resume point of the cursor that reads from it.
   * @param offset - the offset a read starts or ends at.
   * @returns whether a cursor already resumed there, which makes it a sequence boundary this collector produced.
   */
  private resumeCursor(offset: number): boolean {
    const known = this.cursorOffsets.indexOf(offset)
    if (known !== -1) this.cursorOffsets.splice(known, 1)
    this.cursorOffsets.push(offset)
    if (this.cursorOffsets.length > CURSOR_OFFSET_MEMORY) this.cursorOffsets.shift()
    return known !== -1
  }

  /**
   * Byte length of the complete observed stream so far.
   * @returns the number of bytes pushed to this collector.
   */
  totalBytes(): number {
    return this.total
  }

  /**
   * Read one page of the complete observed stream in whole-stream byte
   * coordinates. The bytes come from the in-memory tail once the offset lies
   * inside it, and before that from the spill files covering the offset; a
   * page stops where recovery stops. A page that does not reach the end of
   * the stream ends right after the last line break inside the budget, or at
   * a character boundary when none fits, so text never splits a multi-byte
   * character. A page that reaches the end of a settled stream releases a
   * held-back trailing sequence; while the stream is still live that sequence
   * stays unread for the next page.
   * @param offsetBytes - whole-stream offset to start from.
   * @param maxBytes - page byte budget.
   * @returns the page (empty at or past the end of the stream), or `null` when
   *   no intact spill file covers `offsetBytes` before the in-memory tail.
   */
  // oxlint-disable-next-line typescript/require-await -- async keeps an allocation failure a rejection, not a synchronous throw.
  async readPage(offsetBytes: number, maxBytes: number): Promise<SubprocessOutputPage | null> {
    const totalBytes = this.total
    const end = Math.min(offsetBytes + maxBytes, totalBytes)
    // At or past the end of the stream, or with an empty budget: an empty page that never advances.
    if (end <= offsetBytes) return { text: '', nextOffsetBytes: offsetBytes, totalBytes }
    const recovered = this.recover(offsetBytes, end)
    if (recovered === undefined) return null
    const reachesEnd = recovered.end >= totalBytes
    const lineEnd = recovered.bytes.lastIndexOf(0x0a) + 1
    const window = reachesEnd || lineEnd === 0 ? recovered.bytes : recovered.bytes.subarray(0, lineEnd)
    const decoded = decodeOutputWindow(window, this.decoding, { final: reachesEnd && this.ended, alignedSlice: true })
    return { text: decoded.text, nextOffsetBytes: offsetBytes + decoded.consumedTo, totalBytes }
  }

  /**
   * The raw bytes of `[from, to)` from the sources holding them: the
   * in-memory tail once the range reaches it, and before that the spill file
   * covering each part. The range stops where recovery ends.
   * @param from - whole-stream offset of the first byte.
   * @param to - whole-stream offset just past the last byte.
   * @returns the recovered bytes with the offset they end at, or `undefined` when `from` itself is unrecoverable.
   */
  private recover(from: number, to: number): { bytes: Buffer; end: number } | undefined {
    const windowStart = this.total - this.bytes
    const parts: Buffer[] = []
    let cursor = from
    while (cursor < to) {
      if (cursor >= windowStart) {
        parts.push(Buffer.concat(this.chunks).subarray(cursor - windowStart, to - windowStart))
        cursor = to
        continue
      }
      const segment = this.spills.find(candidate => cursor >= candidate.start && cursor < candidate.end)
      if (segment === undefined) break
      const end = Math.min(to, segment.end)
      const spilled = readSpillRange(segment, cursor, end)
      if (spilled === undefined) break
      parts.push(spilled)
      cursor = end
    }
    return parts.length === 0 ? undefined : { bytes: Buffer.concat(parts), end: cursor }
  }

  /**
   * Copy the retained raw tail with its position in the complete observed stream.
   * @returns independent tail bytes and the total byte count before truncation.
   */
  snapshot(): { bytes: Buffer; totalBytes: number } {
    return { bytes: Buffer.concat(this.chunks), totalBytes: this.total }
  }

  /**
   * Close the spill file once the stream has ended. A failed close (delayed
   * writeback fault) stops advertising that file — it may be missing its
   * tail — and with it the stream's spill paths, while every in-memory read
   * keeps working. Idempotent; the spawn path seals both collectors at
   * settlement so reads after exit never point at a still-open file.
   */
  seal(): void {
    this.ended = true
    const open = this.open
    this.open = undefined
    if (open !== undefined) {
      try {
        closeSync(open.fd)
      } catch {
        // A delayed writeback failure makes the spill unreliable; keep the
        // in-memory result but stop advertising that file.
        this.spills.pop()
        this.spillDisabled = true
      }
    }
    const stray = this.strayFd
    this.strayFd = undefined
    if (stray === undefined) return
    try {
      closeSync(stray)
    } catch {
      // The retry failed too: one descriptor stays open until the host exits, and nothing further can release it.
    }
  }

  /**
   * Seal the spill file and return the final output.
   * @returns the final collected output: tail text, truncation flag, and the spill paths while the files hold the complete stream.
   */
  finalize(): CollectedOutput {
    this.seal()
    return {
      text: decodeOutputWindow(Buffer.concat(this.chunks), this.decoding, { final: true, alignedSlice: true }).text,
      truncated: this.dropped,
      ...this.spillFields(),
    }
  }

  /**
   * The advertised spill: `spillPath` is the first file and `spillPaths` every
   * one in byte order; both are withheld once the files stop holding the
   * complete stream.
   */
  private spillFields(): Pick<CollectedOutput, 'spillPath' | 'spillPaths'> {
    const first = this.spills[0]
    if (first === undefined || this.spillDisabled) return {}
    return { spillPath: first.path, spillPaths: this.spills.map(segment => segment.path) }
  }
}
